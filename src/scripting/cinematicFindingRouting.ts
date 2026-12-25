/**
 * A9 (lowpoly-modler-5pss.4.9): bounded, pure routing layer for
 * `generate-surface-details` and shot-specific geometry findings.
 *
 * This module consumes the landed libraries unmodified:
 * - G3 `diagnosticsExposure` (`DiagnosticEventRow`, `severityRankOf`) built
 *   over G2 `fragileSurfaceDiagnostics` and G1 `posedSurfaceEvidence`;
 * - A6 `shotAnalysis` (`ShotAnalysisFinding`, `ShotAnalysisSample`) — only
 *   its library output is consumed; registration 4.6.1 remains open, so no
 *   advertised `shot-analysis` inspection kind is claimed here;
 * - A1 `cinematicBindings` (`CinematicBindingTargetSet`) for explicit,
 *   resolved subject/owner/material target sets;
 * - the six existing specialist roles mirrored from the host-owned Rust
 *   capability matrix (`src-tauri/crates/modler-mcp/src/specialist.rs`).
 *
 * Contract:
 * - **Proposal only.** No document, session, renderer, file, export or
 *   write handle is accepted or produced. Every route carries an explicit
 *   authorization boundary; `execute: true` or a raw edit batch is denied.
 * - **Deterministic.** Stable finding key + shot dedup, deterministic seeds
 *   from `(request.seed, findingKey, shotKey, revision, targetIds)`, sorted
 *   target sets and stable route ordering.
 * - **Exact evidence separation.** Geometric/topological measurements never
 *   claim rendered contrast. A8 owns pixel/appearance measurements, so
 *   appearance-related routes carry `appearanceMeasured: false` and name
 *   the owning surface/reviewer roles without a contrast verdict.
 * - **Never silent.** Unknown classes, conflicting or missing evidence and
 *   budget/hidden-detail exclusions become explicit `unassigned` rows with
 *   a bounded reason code.
 */
import type { Vec3 } from '../editor/document'
import type { CinematicBindingTargetSet } from './cinematicBindings'
import { severityRankOf, type DiagnosticEventRow } from './diagnosticsExposure'
import type { ShotAnalysisFinding, ShotAnalysisSample } from './shotAnalysis'

// ---------------------------------------------------------------------------
// Constants and errors
// ---------------------------------------------------------------------------

export const CINEMATIC_ROUTING_VERSION = 1
export const CINEMATIC_ROUTING_OPERATION = 'generate-surface-details' as const
export const MAX_FINDING_ROUTING_PAGE_ROWS = 64
export const MAX_FINDING_ROUTING_ROWS = 512
export const MAX_FINDING_ROUTING_TARGET_IDS = 32
export const MAX_FINDING_ROUTING_HANDOFF_IDS = 16
export const MAX_FINDING_ROUTING_OBSERVED_FRAMES = 32
export const MAX_FINDING_ROUTING_DETAIL_CHARS = 240

export type CinematicFindingRoutingErrorCode =
  | 'invalid-input'
  | 'unknown-role'
  | 'unauthorized-role'
  | 'stale-revision'
  | 'cancelled'

export class CinematicFindingRoutingError extends Error {
  readonly code: CinematicFindingRoutingErrorCode
  constructor(code: CinematicFindingRoutingErrorCode, message: string) {
    super(message)
    this.name = 'CinematicFindingRoutingError'
    this.code = code
  }
}

function fail(code: CinematicFindingRoutingErrorCode, message: string): never {
  throw new CinematicFindingRoutingError(code, message)
}

// ---------------------------------------------------------------------------
// Closed specialist role matrix (mirror of the host-owned Rust matrix)
// ---------------------------------------------------------------------------

export const CINEMATIC_SPECIALIST_ROLES = [
  'geometry',
  'surface',
  'animation',
  'cinematographer',
  'sequence-director',
  'reviewer',
] as const

export type CinematicSpecialistRole = (typeof CINEMATIC_SPECIALIST_ROLES)[number]
export type CinematicRoutingRole = CinematicSpecialistRole | 'unassigned'

export interface CinematicRoleCapability {
  readonly role: CinematicSpecialistRole
  readonly readOnly: boolean
  readonly authoring: boolean
  readonly exportAuthorized: false
  readonly authoringPaths: readonly string[]
  readonly allowedCommands: readonly string[]
}

const GEOMETRY_COMMANDS: readonly string[] = [
  'add-mesh', 'add-part', 'align-axis', 'align-parts', 'attach-to-node',
  'bake-recipe', 'bevel-edge', 'bend-part', 'bridge-loops', 'bulk-edit-parts',
  'conform-part', 'connect-points', 'create-arc', 'create-group',
  'create-paired-control-surfaces', 'create-shape', 'create-socket',
  'create-surface', 'cut-face', 'delete-group', 'delete-part', 'detail-preset',
  'displace-part', 'distribute-along-axis', 'distribute-details',
  'duplicate-group', 'duplicate-part', 'extrude-profile', 'fit-between',
  'group-parts', 'inset-face', 'instance-group', 'linear-array', 'loft-profile',
  'look-at', 'make-unique', 'mirror-group', 'move-vertices',
  'offset-along-axis', 'panelize-quad', 'place-on-face', 'pull-face',
  'radial-array', 'radial-group-array', 'randomize-vertices',
  'refresh-instances', 'reparent-node', 'resize-part', 'rotate-around-point',
  'rotate-group', 'rotate-node', 'scatter-parts', 'set-dimensions',
  'set-edge-length', 'set-face-shading', 'set-group-pivot', 'set-part',
  'set-pivot', 'set-primitive-segments', 'set-world-transform', 'shear-part',
  'shell-part', 'simplify-parts', 'smooth-part', 'snap-sockets',
  'subdivide-part', 'sweep-profile', 'taper-part', 'transform-group',
  'transform-part', 'transform-parts', 'twist-part', 'update-annular-recipe',
  'update-longitudinal-loft', 'update-radial-assembly', 'weld-parts',
  'wrap-around',
]

const SURFACE_COMMANDS: readonly string[] = [
  'allocate-face-region', 'assign-material', 'clear-instance-paint-override',
  'create-material', 'create-paint-sheet', 'delete-material', 'detail-preset',
  'detach-material', 'draw-face-shape', 'draw-face-shapes',
  'draw-height-shape', 'fill-face', 'generate-height-from-paint',
  'industrial-panels', 'make-face-paintable', 'pack-parts', 'paint-gradient',
  'paint-pattern', 'paint-stripes', 'project-uv', 'recolor-faces',
  'remap-solid-palette', 'remove-relief', 'set-face-shading',
  'set-instance-material-override', 'set-instance-paint-override',
  'set-part', 'set-relief-enabled', 'set-relief-strength', 'transform-uv',
  'update-material',
]

const ANIMATION_COMMANDS: readonly string[] = [
  'animate-orbit', 'animate-oscillate', 'animate-pulse', 'animate-rotation',
  'bind-procedural-chain', 'bind-skin', 'capture-shared-rig',
  'clear-shared-rig', 'close-loop', 'create-clip', 'delete-clip',
  'delete-key', 'exchange-weighted-module', 'move-key', 'repeat-node-tracks',
  'replace-component', 'set-key', 'set-pivot', 'set-skin-weights',
  'transfer-weights', 'update-clip',
]

const CINEMATOGRAPHER_COMMANDS: readonly string[] = [
  'bind-camera', 'delete-camera-key', 'detach-camera', 'move-camera-key',
  'replace-camera-keys', 'save-camera', 'set-camera-key',
]

export const CINEMATIC_ROLE_CAPABILITIES: Readonly<Record<CinematicSpecialistRole, CinematicRoleCapability>> = {
  geometry: {
    role: 'geometry',
    readOnly: false,
    authoring: true,
    exportAuthorized: false,
    authoringPaths: ['forms', 'groups', 'creation-profiles', 'geometry-edit', 'inspect', 'render'],
    allowedCommands: GEOMETRY_COMMANDS,
  },
  surface: {
    role: 'surface',
    readOnly: false,
    authoring: true,
    exportAuthorized: false,
    authoringPaths: ['paint', 'materials', 'uv', 'normal-bake', 'relief', 'inspect', 'render'],
    allowedCommands: SURFACE_COMMANDS,
  },
  animation: {
    role: 'animation',
    readOnly: false,
    authoring: true,
    exportAuthorized: false,
    authoringPaths: ['clips', 'keys', 'motion-bakes', 'shared-rigs', 'skin-authoring', 'inspect', 'render'],
    allowedCommands: ANIMATION_COMMANDS,
  },
  cinematographer: {
    role: 'cinematographer',
    readOnly: false,
    authoring: true,
    exportAuthorized: false,
    authoringPaths: ['cameras', 'camera-keys', 'bindings', 'shot-planning', 'inspect', 'render'],
    allowedCommands: CINEMATOGRAPHER_COMMANDS,
  },
  'sequence-director': {
    role: 'sequence-director',
    readOnly: true,
    authoring: false,
    exportAuthorized: false,
    authoringPaths: ['inspect', 'render', 'review', 'sequence-planning'],
    allowedCommands: [],
  },
  reviewer: {
    role: 'reviewer',
    readOnly: true,
    authoring: false,
    exportAuthorized: false,
    authoringPaths: ['inspect', 'render', 'review'],
    allowedCommands: [],
  },
}

/** Operations outside every specialist role matrix (and inside no proposal). */
export const CINEMATIC_FORBIDDEN_OPERATIONS: readonly string[] = [
  'apply-raw-edit-batch',
  'apply_edits',
  'edit-batch',
  'save-project',
  'export-scene',
  'snapshot-project',
  'new-project',
  'open-project',
  'import-model',
  'insert-component',
  'assign-normal-map',
  'bake-surface-normals',
  'set-presentation',
]

export function isCinematicSpecialistRole(value: unknown): value is CinematicSpecialistRole {
  return typeof value === 'string'
    && (CINEMATIC_SPECIALIST_ROLES as readonly string[]).includes(value)
}

export function roleAllowsCommand(role: CinematicSpecialistRole, command: string): boolean {
  return CINEMATIC_ROLE_CAPABILITIES[role].allowedCommands.includes(command)
}

export function roleAllowsPath(role: CinematicSpecialistRole, path: string): boolean {
  return CINEMATIC_ROLE_CAPABILITIES[role].authoringPaths.includes(path)
}

export interface CinematicRoleAuthorizationInput {
  /** Requesting or executing role; unknown roles fail closed. */
  role: unknown
  /** True when the caller asks to execute rather than propose. */
  execute?: boolean
  /** Explicit native command types the caller asks to run. */
  commands?: readonly string[]
  /** Capability paths the caller asks to authorize. */
  paths?: readonly string[]
}

export interface CinematicRoleAuthorizationResult {
  role: CinematicSpecialistRole
  readOnly: boolean
  authoring: boolean
  exportAuthorized: false
  proposalOnly: true
  authorizedCommands: string[]
  authorizedPaths: string[]
}

/**
 * Deny unknown roles and any attempt at execution, raw edit batches,
 * file/export operations or commands outside the trusted role matrix.
 * Proposing work for another owning role is always allowed; this function
 * never forwards or applies anything.
 */
export function assertCinematicRoleAuthorization(
  input: CinematicRoleAuthorizationInput,
): CinematicRoleAuthorizationResult {
  if (!isCinematicSpecialistRole(input.role)) {
    fail('unknown-role', 'Unknown specialist role')
  }
  const cap = CINEMATIC_ROLE_CAPABILITIES[input.role]
  if (input.execute === true) {
    fail('unauthorized-role', 'A9 routing is proposal-only; execution requires the owning specialist role')
  }
  const commands = input.commands ?? []
  for (const command of commands) {
    if (CINEMATIC_FORBIDDEN_OPERATIONS.includes(command) || !roleAllowsCommand(input.role, command)) {
      fail('unauthorized-role', 'Command is outside the configured specialist role capability matrix')
    }
  }
  const paths = input.paths ?? []
  for (const path of paths) {
    if (!roleAllowsPath(input.role, path)) {
      fail('unauthorized-role', 'Capability path is outside the configured specialist role matrix')
    }
  }
  return {
    role: input.role,
    readOnly: cap.readOnly,
    authoring: cap.authoring,
    exportAuthorized: false,
    proposalOnly: true,
    authorizedCommands: [...cap.allowedCommands],
    authorizedPaths: [...cap.authoringPaths],
  }
}

// ---------------------------------------------------------------------------
// Bounded proposal operation catalog (G4-G7 + A4/A5 + read-only review)
// ---------------------------------------------------------------------------

export type CinematicRoutingOperationSource =
  | 'G4' | 'G5' | 'G6' | 'G7' | 'G3-surface' | 'A4' | 'A5' | 'review'

export interface CinematicProposalOperationSpec {
  readonly operation: string
  readonly ownerRole: CinematicSpecialistRole
  readonly commandTypes: readonly string[]
  readonly source: CinematicRoutingOperationSource
  /** A4/A5 catalog operation name when the owner must plan it, never raw commands. */
  readonly plannedOperation?: string
  readonly summary: string
}

export const CINEMATIC_PROPOSAL_OPERATIONS: readonly CinematicProposalOperationSpec[] = [
  {
    operation: 'conform-supported-detail',
    ownerRole: 'geometry',
    commandTypes: ['conform-part', 'refresh-instances'],
    source: 'G4',
    summary: 'Reflow a conformed detail on its saved face anchor with signed clearance.',
  },
  {
    operation: 'cut-supported-aperture',
    ownerRole: 'geometry',
    commandTypes: ['inset-face', 'cut-face', 'bevel-edge'],
    source: 'G5',
    summary: 'Cut a supported recess or opening with a beveled lip and preserved thickness.',
  },
  {
    operation: 'generate-seeded-detail',
    ownerRole: 'geometry',
    commandTypes: ['detail-preset', 'distribute-details', 'update-radial-assembly'],
    source: 'G6',
    summary: 'Regenerate deterministic seeded ribbing, grilles or radial fittings with clearance.',
  },
  {
    operation: 'resolve-surface-geometry',
    ownerRole: 'geometry',
    commandTypes: ['set-dimensions', 'transform-part', 'weld-parts'],
    source: 'G4',
    summary: 'Resolve depth ties, collapse or penetration by bounded topology/separation repair.',
  },
  {
    operation: 'repair-fracture-clearance',
    ownerRole: 'geometry',
    commandTypes: ['set-dimensions', 'transform-part', 'shell-part'],
    source: 'G7',
    summary: 'Correct unsafe partial-fracture or service-run clearance without destructive cuts.',
  },
  {
    operation: 'paint-explicit-faces',
    ownerRole: 'surface',
    commandTypes: ['make-face-paintable', 'fill-face', 'paint-pattern'],
    source: 'G3-surface',
    summary: 'Scope mapped paint to explicit faces with no contrast claim (A8 owns pixels).',
  },
  {
    operation: 'resolve-uv-overlap',
    ownerRole: 'surface',
    commandTypes: ['project-uv', 'transform-uv', 'fill-face'],
    source: 'G3-surface',
    summary: 'Resolve explicit atlas/UV paint conflicts without reshaping geometry.',
  },
  {
    operation: 'resolve-material-sorting',
    ownerRole: 'surface',
    commandTypes: ['update-material', 'assign-material'],
    source: 'G3-surface',
    summary: 'Scope blend/material sorting changes to explicit consumers; overlap is risk only.',
  },
  {
    operation: 'inspect-moving-panel-keys',
    ownerRole: 'animation',
    commandTypes: ['set-key', 'move-key'],
    source: 'A5',
    summary: 'Inspect or adjust explicit subject keys at the worst sampled frame.',
  },
  {
    operation: 'create-flight-path',
    ownerRole: 'animation',
    commandTypes: [],
    source: 'A4',
    plannedOperation: 'create-flight-path',
    summary: 'Propose an editable flight path/key cue for the animation owner to plan.',
  },
  {
    operation: 'adjust-shot-framing',
    ownerRole: 'cinematographer',
    commandTypes: ['save-camera', 'set-camera-key', 'move-camera-key'],
    source: 'A5',
    summary: 'Adjust saved camera or camera keys on the explicit shot camera only.',
  },
  {
    operation: 'bind-camera-to-subject',
    ownerRole: 'cinematographer',
    commandTypes: [],
    source: 'A4',
    plannedOperation: 'bind-camera-to-subject',
    summary: 'Propose a chase/shoulder camera binding for the cinematographer to plan.',
  },
  {
    operation: 'retime-sequence',
    ownerRole: 'sequence-director',
    commandTypes: [],
    source: 'A4',
    plannedOperation: 'retime-sequence',
    summary: 'Propose a bounded timing ripple on linked cues without mesh rights.',
  },
  {
    operation: 'create-light-flicker',
    ownerRole: 'sequence-director',
    commandTypes: [],
    source: 'A4',
    plannedOperation: 'create-light-flicker',
    summary: 'Propose seeded seek-stable relay flicker keys on an explicit relay set.',
  },
  {
    operation: 'verify-independent-evidence',
    ownerRole: 'reviewer',
    commandTypes: [],
    source: 'review',
    summary: 'Independently verify worst-frame visibility/contact evidence; read-only.',
  },
  {
    operation: 'review-worst-frame',
    ownerRole: 'reviewer',
    commandTypes: [],
    source: 'review',
    summary: 'Confirm declared intentional contact at the pinned sample; no repair.',
  },
]

const PROPOSAL_OPERATION_BY_NAME = new Map(
  CINEMATIC_PROPOSAL_OPERATIONS.map((spec) => [spec.operation, spec]),
)

// ---------------------------------------------------------------------------
// Request and result types
// ---------------------------------------------------------------------------

export interface CinematicShotRegionInput {
  /** Stable shot/region id matching DiagnosticEventRow.shotKey or A6 shotId. */
  shotKey: string
  cameraId?: string | null
  clipId?: string | null
  startFrame?: number
  endFrame?: number
  /** Explicit part ids visible/selected in this shot region; never a global default. */
  visiblePartIds?: readonly string[]
  /** Director-declared deliberate crop/darkness/intentional exception. */
  deliberate?: boolean
}

export interface CinematicProjectedBudget {
  /** Output gate in pixels. */
  width: number
  height: number
  /** Minimum projected pixels for a detail to be worth routing. */
  minVisiblePx?: number
  maxTargetParts?: number
  maxTargetFaces?: number
  maxProposals?: number
}

export type CinematicEvidenceConflictReason =
  | 'conflicting-owner-roles'
  | 'conflicting-shot-camera'
  | 'conflicting-sample-time'
  | 'conflicting-deliberate-intent'

export interface CinematicEvidenceConflict {
  findingKey: string
  shotKey?: string | null
  reason: CinematicEvidenceConflictReason
  competingRoles?: readonly CinematicSpecialistRole[]
}

export interface CinematicSurfaceDetailRequest {
  version?: 1
  /** Revision pin; stale pins reject. */
  baseRevision: number
  /** Project generation token; required so no implicit defaults are guessed. */
  generation: string
  /** Closed specialist role making the request. */
  requestingRole: string
  operation?: typeof CINEMATIC_ROUTING_OPERATION
  /** Selected shot regions (bounded by caller). */
  shotRegions?: readonly CinematicShotRegionInput[]
  /** G3 diagnostic event rows to route. */
  events: readonly DiagnosticEventRow[]
  /** A6 findings joined by stable subject id, source frame and impact. */
  shotAnalysisFindings?: readonly ShotAnalysisFinding[]
  /** A6 samples used to resolve sampleId -> shot/camera/beat evidence. */
  shotAnalysisSamples?: readonly ShotAnalysisSample[]
  /** A1 explicitly resolved target set (optional). */
  resolvedBindingTargets?: CinematicBindingTargetSet | null
  /** Deterministic unsigned 32-bit seed for generated detail requests. */
  seed: number
  /** Explicit allowed surface part ids; omitted means finding ids only. */
  allowedSurfaceIds?: readonly string[]
  /** Explicit signed clearance in meters for near-surface detail proposals. */
  clearanceM: number
  projectedBudget: CinematicProjectedBudget
  /** Explicit subject ids the caller knows are moving panels (no motion inferred from frame spread alone). */
  movingSubjectIds?: readonly string[]
  /** Explicit caller conflicts that must never be silently resolved. */
  conflicts?: readonly CinematicEvidenceConflict[]
  /** Optional authorization check on caller-supplied commands. */
  requestedCommands?: readonly string[]
  /** Any execution request is denied; routing is proposal-only. */
  execute?: boolean
}

export interface CinematicFindingRoutingOptions {
  signal?: AbortSignal
  /** Expected live revision; a mismatch rejects the whole run as stale. */
  expectedRevision?: number
  /** Liveness probe rechecked between findings. */
  isCurrent?: () => boolean
}

export type CinematicFindingEvidenceKind =
  | 'geometric'
  | 'rendered-appearance'
  | 'bounds-only'
  | 'intentional'

export interface CinematicFindingTargetExclusion {
  id: string
  reason:
    | 'outside-visible-region'
    | 'outside-allowed-surfaces'
    | 'below-projected-budget'
    | 'target-budget-exceeded'
    | 'outside-resolved-bindings'
}

export interface CinematicFindingTargetSet {
  partIds: string[]
  faceIds: string[]
  textureIds: string[]
  materialIds: string[]
  ownerNodeIds: string[]
  subjectNodeIds: string[]
  affectedNodeIds: string[]
  excludedIds: CinematicFindingTargetExclusion[]
}

export interface CinematicFindingEvidence {
  kind: CinematicFindingEvidenceKind
  /** Rendered pixel contrast is never claimed by this geometric routing layer (A8 owns it). */
  appearanceMeasured: false
  source: 'G3-diagnostics' | 'A6-shot-analysis' | 'G3+A6'
  shotKey: string | null
  cameraId: string | null
  clipId: string | null
  sampleKind: 'rest' | 'clip'
  worstFrame: number | null
  firstFrame: number | null
  lastFrame: number | null
  observedFrames: number[]
  observedCount: number
  thresholdPx: number | null
  thresholdNdc: number | null
  measuredAtWorst: Record<string, number>
  witnessPoint: Vec3 | null
  sampleIds: string[]
  outputIndices: number[]
  beatIds: string[]
  joinedFindingIds: string[]
  /** Bounded conflict/unavailable codes, never silently dropped. */
  evidenceNotes: string[]
}

export interface CinematicFindingPriority {
  /** 1 = highest priority after stable ordering. */
  rank: number
  score: number
  severityRank: number
  worstFrame: number | null
  thresholdPx: number | null
  thresholdNdc: number | null
  measuredAtWorst: number | null
  breachRatio: number | null
  basis: string
}

export interface CinematicProposalAuthorization {
  status: 'proposal-only'
  executionPermittedForRequestingRole: false
  rawEditBatchIncluded: false
  implicitGlobalDefaults: false
  fileOrExportOps: false
  reason: string
}

export interface CinematicBoundedProposal {
  operation: string
  source: CinematicRoutingOperationSource
  plannedOperation: string | null
  ownerRole: CinematicSpecialistRole
  requestingRole: CinematicSpecialistRole
  commandTypes: string[]
  /** Deterministic seed for seeded detail requests. */
  seed: number
  params: Record<string, number | string | boolean | readonly (number | string | boolean)[]>
  authorization: CinematicProposalAuthorization
  unsafeNearSurfaceConflict: boolean
  verificationCriterion: string
}

export interface CinematicFindingRoute {
  /** Stable dedup key `${findingKey}|${shotKey}|${ownerRole}|${operation}`. */
  key: string
  /** Stable finding key from G3 (`DiagnosticEventRow.key`) or `a6:<finding.id>`. */
  findingKey: string
  findingClass: string
  shotKey: string | null
  evidenceKey: string
  role: CinematicRoutingRole
  unassignedReason: string | null
  targetSet: CinematicFindingTargetSet
  evidence: CinematicFindingEvidence
  priority: CinematicFindingPriority | null
  proposal: CinematicBoundedProposal | null
  recheck: {
    shotKey: string | null
    cameraId: string | null
    clipId: string | null
    worstFrame: number | null
    /** Bounded to <=16 for review_model visibility checks / focusIds. */
    targetIds: string[]
    instruction: string
  }
}

export interface CinematicFindingRoutingCounts {
  total: number
  byRole: Record<string, number>
  byClass: Record<string, number>
  actionableCount: number
  unassignedCount: number
}

export interface CinematicFindingRoutingResult {
  kind: 'cinematic-finding-routing'
  version: 1
  revision: number
  generation: string
  requestingRole: CinematicSpecialistRole
  operation: typeof CINEMATIC_ROUTING_OPERATION
  status: 'proposal-only'
  routes: CinematicFindingRoute[]
  total: number
  counts: CinematicFindingRoutingCounts
  coverage: {
    status: 'complete' | 'incomplete'
    incompleteReasons: string[]
    /** Events or proposals suppressed by budget (named in unassigned rows). */
    suppressedCount: number
  }
  authorization: {
    status: 'proposal-only'
    requestingRole: CinematicSpecialistRole
    writesPerformed: false
    rawEditBatchIncluded: false
    fileOrExportOps: false
    directorMeshRightsGranted: false
  }
  nextCursor: null
}

export interface CinematicFindingRoutingPage {
  kind: 'cinematic-finding-routing-page'
  version: 1
  revision: number
  rows: CinematicFindingRoute[]
  total: number
  counts: CinematicFindingRoutingCounts
  coverage: CinematicFindingRoutingResult['coverage']
  nextCursor: { revision: number; offset: number } | null
}

/** Read-only handoff rows shaped for existing `review_model` / specialist_review tools. */
export interface CinematicFindingHandoffRow {
  key: string
  findingKey: string
  findingClass: string
  revision: number
  shotKey: string | null
  cameraId: string | null
  clipId: string | null
  frame: number | null
  suggestedOwnerRole: CinematicRoutingRole
  unassignedReason: string | null
  evidenceKind: CinematicFindingEvidenceKind
  appearanceMeasured: false
  priorityRank: number | null
  targetIds: string[]
  focusIds: string[]
  detailPairs: Array<{ detailId: string; supportId: string }>
  materialIds: string[]
  excludedIds: CinematicFindingTargetExclusion[]
  proposalOperation: string | null
  plannedOperation: string | null
  commandTypes: string[]
  verificationCriterion: string
  writesPerformed: false
  approvalChanged: false
  dataOnly: true
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function round9(value: number): number {
  return Math.round(value * 1e9) / 1e9
}

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6
}

function hashString(text: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0)
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).sort()
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(',')}}`
}

function boundedDetail(text: string): string {
  return text.length <= MAX_FINDING_ROUTING_DETAIL_CHARS
    ? text
    : `${text.slice(0, MAX_FINDING_ROUTING_DETAIL_CHARS - 1)}…`
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values.filter((v) => typeof v === 'string' && v.length > 0))].sort()
}

function boundedIds(values: readonly string[], limit: number): string[] {
  return sortedUnique(values).slice(0, limit)
}

function eventShotKey(event: DiagnosticEventRow): string | null {
  return event.shotKey !== null && event.shotKey.length > 0 ? event.shotKey : null
}

function evidenceKeyFor(findingKey: string, shotKey: string | null): string {
  return `${findingKey}|${shotKey ?? 'no-shot'}`
}

function routeKeyFor(
  findingKey: string,
  shotKey: string | null,
  role: CinematicRoutingRole,
  operation: string,
): string {
  return `${evidenceKeyFor(findingKey, shotKey)}|${role}|${operation}`
}

/** Deterministic 32-bit seed for one finding's bounded detail request. */
export function seededDetailSeed(
  request: { seed: number; baseRevision: number },
  findingKey: string,
  shotKey: string | null,
  partIds: readonly string[],
): number {
  return hashString(stableStringify({
    seed: request.seed,
    revision: request.baseRevision,
    findingKey,
    shotKey,
    partIds: sortedUnique(partIds),
  }))
}

function measuredMetricAtWorst(event: DiagnosticEventRow): number | null {
  const atWorst = event.measurements.atWorst
  for (const key of [
    'minCrossSectionWidthPx',
    'projectedThicknessPx',
    'overallWidthPx',
    'projectedAreaPx',
    'projectedLengthPx',
    'absSeparationNdc',
    'gapM',
    'overlapAreaPx',
  ]) {
    const value = atWorst[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return null
}

function confidenceThreshold(event: DiagnosticEventRow): number | null {
  return event.thresholdPx ?? event.thresholdNdc
}

function priorityOf(event: DiagnosticEventRow, score: number, rank: number): CinematicFindingPriority {
  const severityRank = severityRankOf(event.severity, event.defectClaim)
  const measured = measuredMetricAtWorst(event)
  const threshold = confidenceThreshold(event)
  const breachRatio = measured !== null && threshold !== null && threshold !== 0
    ? round6(measured / threshold)
    : null
  const parts = [
    `severity=${event.severity}(${severityRank})`,
    event.worstFrame === null ? 'sample=rest' : `worstFrame=${event.worstFrame}`,
  ]
  if (threshold !== null) parts.push(`threshold=${threshold}`)
  if (measured !== null) parts.push(`measured=${round9(measured)}`)
  if (breachRatio !== null) parts.push(`breachRatio=${breachRatio}`)
  return {
    rank,
    score: round6(score),
    severityRank,
    worstFrame: event.worstFrame,
    thresholdPx: event.thresholdPx,
    thresholdNdc: event.thresholdNdc,
    measuredAtWorst: measured,
    breachRatio,
    basis: parts.join('; '),
  }
}

function scoreForEvent(event: DiagnosticEventRow): number {
  const severityRank = severityRankOf(event.severity, event.defectClaim)
  const measured = measuredMetricAtWorst(event)
  const threshold = confidenceThreshold(event)
  const deficit = measured !== null && threshold !== null && threshold > 0
    ? Math.min(1, Math.max(0, 1 - measured / threshold))
    : 0
  // Higher is more urgent. Worst frame breaks ties deterministically.
  return severityRank * 1000 + deficit * 100 - (event.worstFrame ?? -1) * 0.001
}

// ---------------------------------------------------------------------------
// Finding-class ownership map
// ---------------------------------------------------------------------------

interface ClassRoutingRule {
  readonly operations: readonly string[]
  readonly evidenceKind: CinematicFindingEvidenceKind
  readonly requiresCamera?: boolean
  readonly requiresFrameWhenClip?: boolean
  readonly unsafeNearSurface?: boolean
  readonly verificationCriterion: string
}

const CLASS_ROUTING: Readonly<Record<string, ClassRoutingRule>> = {
  'subpixel-thin-strip': {
    operations: ['generate-seeded-detail', 'paint-explicit-faces'],
    evidenceKind: 'geometric',
    unsafeNearSurface: true,
    verificationCriterion: 'Recheck the pinned close-shot worst frame and a distant view after repair; strip width >= declared threshold.',
  },
  'subpixel-thickness': {
    operations: ['conform-supported-detail', 'paint-explicit-faces'],
    evidenceKind: 'geometric',
    unsafeNearSurface: true,
    verificationCriterion: 'Recheck sheet thickness at the pinned worst frame and the wide view; no new near-surface conflict.',
  },
  'edge-on-collapse': {
    operations: ['conform-supported-detail', 'adjust-shot-framing'],
    evidenceKind: 'geometric',
    requiresCamera: true,
    unsafeNearSurface: true,
    verificationCriterion: 'Recheck facing cosine and projected width from the pinned camera; verify near and distant views.',
  },
  'uv-overlap': {
    operations: ['resolve-uv-overlap', 'verify-independent-evidence'],
    evidenceKind: 'geometric',
    verificationCriterion: 'Recheck overlapping UV pairs on the explicit texture; preserve declared mirrored/reused islands.',
  },
  'depth-tie': {
    operations: ['resolve-surface-geometry', 'verify-independent-evidence'],
    evidenceKind: 'geometric',
    unsafeNearSurface: true,
    verificationCriterion: 'Recheck |delta NDC| at the worst frame; confirm welded-preview/clearance and no new penetration.',
  },
  'transparent-depth-tie': {
    operations: ['resolve-surface-geometry', 'resolve-material-sorting', 'verify-independent-evidence'],
    evidenceKind: 'geometric',
    unsafeNearSurface: true,
    verificationCriterion: 'Recheck separation and blend order at the worst frame; overlap alone never proves a sorting defect.',
  },
  penetration: {
    operations: ['repair-fracture-clearance', 'verify-independent-evidence'],
    evidenceKind: 'geometric',
    unsafeNearSurface: true,
    verificationCriterion: 'Recheck intersection at the pinned worst frame and adjacent sampled poses with positive clearance.',
  },
  'flipped-normal': {
    operations: ['resolve-surface-geometry', 'verify-independent-evidence'],
    evidenceKind: 'geometric',
    verificationCriterion: 'Recheck winding/normal consistency across shared edges at the pinned sample.',
  },
  floating: {
    operations: ['resolve-surface-geometry', 'verify-independent-evidence'],
    evidenceKind: 'geometric',
    verificationCriterion: 'Recheck contact clearance at the pinned pose; do not infer a defect from bounds alone.',
  },
  buried: {
    operations: ['resolve-surface-geometry', 'verify-independent-evidence'],
    evidenceKind: 'geometric',
    verificationCriterion: 'Recheck occlusion/contact with independent visibility evidence before any repair.',
  },
  'subpixel-light': {
    operations: ['paint-explicit-faces', 'verify-independent-evidence'],
    evidenceKind: 'rendered-appearance',
    verificationCriterion: 'A8 owns rendered pixel/contrast measurement; recheck explicit face mapping at the pinned camera without claiming contrast here.',
  },
  contact: {
    operations: ['verify-independent-evidence'],
    evidenceKind: 'bounds-only',
    verificationCriterion: 'Independently verify actual contact and intent at the pinned sample; bounds alone never prove a defect.',
  },
  near: {
    operations: ['verify-independent-evidence'],
    evidenceKind: 'bounds-only',
    verificationCriterion: 'Independently verify near-surface clearance at the pinned sample before authoring detail.',
  },
  'intentional-contact': {
    operations: ['review-worst-frame'],
    evidenceKind: 'intentional',
    verificationCriterion: 'Preserve declared intentional intent; independent reviewer confirms the pinned sample only.',
  },
}

const A6_FINDING_OPERATION: Readonly<Record<string, string>> = {
  'world-speed': 'inspect-moving-panel-keys',
  'angular-rate': 'inspect-moving-panel-keys',
  acceleration: 'inspect-moving-panel-keys',
  'unmarked-jump': 'inspect-moving-panel-keys',
  'projected-drift': 'inspect-moving-panel-keys',
  'edge-crop': 'adjust-shot-framing',
  'edge-clearance': 'adjust-shot-framing',
  'lens-discontinuity': 'adjust-shot-framing',
  'camera-speed': 'adjust-shot-framing',
  'intentional-cut': 'retime-sequence',
  'depth-unavailable': 'verify-independent-evidence',
}

// ---------------------------------------------------------------------------
// Joining A6 findings by stable ID, time and impact
// ---------------------------------------------------------------------------

interface JoinedA6 {
  findings: ShotAnalysisFinding[]
  sampleIds: string[]
  outputIndices: number[]
  beatIds: string[]
  shotIds: string[]
  cameraIds: string[]
}

function joinShotAnalysis(
  event: DiagnosticEventRow,
  findings: readonly ShotAnalysisFinding[],
  samples: readonly ShotAnalysisSample[],
): JoinedA6 {
  if (findings.length === 0) {
    return { findings: [], sampleIds: [], outputIndices: [], beatIds: [], shotIds: [], cameraIds: [] }
  }
  const sampleById = new Map(samples.map((sample) => [sample.sampleId, sample]))
  const eventParts = new Set(event.partIds)
  const first = event.firstFrame ?? event.worstFrame
  const last = event.lastFrame ?? event.worstFrame
  const matched = findings.filter((finding) => {
    const idMatch = finding.subjectId !== null
      && (eventParts.has(finding.subjectId)
        || (event.faceIds.some((face) => face.startsWith(`${finding.subjectId}-`))))
    const timeMatch = event.worstFrame !== null
      && finding.sourceFrame === event.worstFrame
    const spanMatch = first !== null && last !== null
      && finding.sourceFrame >= first && finding.sourceFrame <= last
    const sample = sampleById.get(finding.sampleId)
    const sampleIdMatch = sample !== undefined
      && sample.subjects.some((subject) => eventParts.has(subject.subjectId))
      && (event.worstFrame === null || sample.sourceFrame === event.worstFrame)
    // Stable ID + time + impact (a finding with a measured impact or an
    // explicit subject/sample relation): never join on time alone.
    return (idMatch && (timeMatch || spanMatch)) || sampleIdMatch
  })
  const sampleIds = sortedUnique(matched.map((f) => f.sampleId))
  const outputIndices = sortedUnique(matched.map((f) => String(f.outputIndex)))
    .map((v) => Number(v)).sort((a, b) => a - b)
  const beatIds = sortedUnique(matched.map((f) => f.beatId).filter((v): v is string => v !== null))
  const shotIds = sortedUnique(sampleIds.map((id) => sampleById.get(id)?.shotId ?? '')
    .filter((v) => v.length > 0))
  const cameraIds = sortedUnique(sampleIds.map((id) => sampleById.get(id)?.cameraId ?? '')
    .filter((v) => v.length > 0))
  return {
    findings: matched,
    sampleIds,
    outputIndices,
    beatIds,
    shotIds,
    cameraIds,
  }
}

// ---------------------------------------------------------------------------
// Target-set resolution (explicit, deterministic, no global defaults)
// ---------------------------------------------------------------------------

function resolveTargetSet(input: {
  event: DiagnosticEventRow
  region: CinematicShotRegionInput | null
  request: CinematicSurfaceDetailRequest
}): CinematicFindingTargetSet {
  const { event, region, request } = input
  const allowed = request.allowedSurfaceIds !== undefined
    ? new Set(request.allowedSurfaceIds)
    : null
  const visible = region?.visiblePartIds !== undefined
    ? new Set(region.visiblePartIds)
    : null
  const binding = request.resolvedBindingTargets
  const bindingParts = binding !== undefined && binding !== null
    ? new Set(binding.affectedNodeIds)
    : null

  const excluded: CinematicFindingTargetExclusion[] = []
  const partIds: string[] = []
  for (const partId of sortedUnique(event.partIds)) {
    if (visible !== null && !visible.has(partId)) {
      excluded.push({ id: partId, reason: 'outside-visible-region' })
      continue
    }
    if (allowed !== null && !allowed.has(partId)) {
      excluded.push({ id: partId, reason: 'outside-allowed-surfaces' })
      continue
    }
    if (bindingParts !== null && !bindingParts.has(partId)) {
      excluded.push({ id: partId, reason: 'outside-resolved-bindings' })
      continue
    }
    partIds.push(partId)
  }
  const maxParts = request.projectedBudget.maxTargetParts
  if (maxParts !== undefined && partIds.length > maxParts) {
    for (const id of partIds.slice(maxParts)) {
      excluded.push({ id, reason: 'target-budget-exceeded' })
    }
    partIds.length = maxParts
  }
  const partSet = new Set(partIds)
  const faceIds = sortedUnique(event.faceIds)
    .filter((faceId) => partIds.some((partId) => faceId.startsWith(`${partId}-face`) || faceId.startsWith(`${partId}-`)))
  const maxFaces = request.projectedBudget.maxTargetFaces
  if (maxFaces !== undefined && faceIds.length > maxFaces) {
    for (const id of faceIds.slice(maxFaces)) {
      excluded.push({ id, reason: 'target-budget-exceeded' })
    }
    faceIds.length = maxFaces
  }
  const textureIds = sortedUnique(event.textureId !== null ? [event.textureId] : [])
  const materialIds = binding !== undefined && binding !== null
    ? boundedIds(binding.materialIds.filter(() => partSet.size === 0 || binding.materialConsumerPartIds
      .some((consumer) => partSet.has(consumer))), MAX_FINDING_ROUTING_TARGET_IDS)
    : []
  return {
    partIds,
    faceIds,
    textureIds,
    materialIds,
    ownerNodeIds: binding !== undefined && binding !== null
      ? boundedIds(binding.ownerNodeIds, MAX_FINDING_ROUTING_TARGET_IDS)
      : [],
    subjectNodeIds: binding !== undefined && binding !== null
      ? boundedIds(binding.subjectNodeIds.filter((id) => partSet.has(id)), MAX_FINDING_ROUTING_TARGET_IDS)
      : [],
    affectedNodeIds: boundedIds(partIds, MAX_FINDING_ROUTING_TARGET_IDS),
    excludedIds: excluded.slice(0, MAX_FINDING_ROUTING_TARGET_IDS),
  }
}

// ---------------------------------------------------------------------------
// Proposal construction
// ---------------------------------------------------------------------------

function buildProposal(input: {
  spec: CinematicProposalOperationSpec
  request: CinematicSurfaceDetailRequest
  requestingRole: CinematicSpecialistRole
  findingKey: string
  shotKey: string | null
  targetSet: CinematicFindingTargetSet
  worstFrame: number | null
  unsafeNearSurface: boolean
  verificationCriterion: string
}): CinematicBoundedProposal | null {
  const { spec, request, targetSet } = input
  if (!spec.commandTypes.every((command) => roleAllowsCommand(spec.ownerRole, command))) {
    return null
  }
  if (spec.ownerRole === 'sequence-director' && spec.plannedOperation === undefined) {
    return null
  }
  const seed = seededDetailSeed(request, input.findingKey, input.shotKey, targetSet.partIds)
  const params: Record<string, number | string | boolean | readonly (number | string | boolean)[]> = {
    revision: request.baseRevision,
    generation: request.generation,
    operation: request.operation ?? CINEMATIC_ROUTING_OPERATION,
    seed,
    clearanceM: round6(request.clearanceM),
    gateWidth: request.projectedBudget.width,
    gateHeight: request.projectedBudget.height,
    targetPartIds: targetSet.partIds,
    targetFaceIds: targetSet.faceIds,
    ...(input.worstFrame !== null ? { worstFrame: input.worstFrame } : {}),
    ...(input.shotKey !== null ? { shotKey: input.shotKey } : {}),
    maxCount: request.projectedBudget.maxProposals ?? 1,
    implicitGlobalDefaults: false,
  }
  if (spec.source === 'G4' || spec.source === 'G6' || spec.source === 'G7') {
    params.detailSeed = seed
    params.density = 1
  }
  if (spec.source === 'G6' && request.projectedBudget.minVisiblePx !== undefined) {
    params.minVisiblePx = request.projectedBudget.minVisiblePx
  }
  if (targetSet.textureIds.length > 0) params.textureIds = targetSet.textureIds
  if (targetSet.materialIds.length > 0) params.materialIds = targetSet.materialIds
  const needsTargets = spec.ownerRole !== 'reviewer' && spec.ownerRole !== 'sequence-director'
  if (needsTargets && targetSet.partIds.length === 0 && targetSet.faceIds.length === 0) {
    return null
  }
  return {
    operation: spec.operation,
    source: spec.source,
    plannedOperation: spec.plannedOperation ?? null,
    ownerRole: spec.ownerRole,
    requestingRole: input.requestingRole,
    commandTypes: [...spec.commandTypes],
    seed,
    params,
    authorization: {
      status: 'proposal-only',
      executionPermittedForRequestingRole: false,
      rawEditBatchIncluded: false,
      implicitGlobalDefaults: false,
      fileOrExportOps: false,
      reason: `Proposal only; owning specialist role "${spec.ownerRole}" must inspect the fresh revision and preflight before any write.`,
    },
    unsafeNearSurfaceConflict: input.unsafeNearSurface,
    verificationCriterion: boundedDetail(input.verificationCriterion),
  }
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function validateRequest(request: CinematicSurfaceDetailRequest): CinematicSpecialistRole {
  if (!isRecord(request)) fail('invalid-input', 'routing request must be an object')
  const auth = assertCinematicRoleAuthorization({
    role: request.requestingRole,
    execute: request.execute,
    commands: request.requestedCommands,
  })
  if (request.version !== undefined && request.version !== CINEMATIC_ROUTING_VERSION) {
    fail('invalid-input', 'unsupported routing request version')
  }
  if (request.operation !== undefined && request.operation !== CINEMATIC_ROUTING_OPERATION) {
    fail('invalid-input', 'unsupported cinematic operation')
  }
  if (!isSafeNonNegativeInteger(request.baseRevision)) {
    fail('invalid-input', 'baseRevision must be a non-negative safe integer')
  }
  if (typeof request.generation !== 'string' || request.generation.trim().length === 0) {
    fail('invalid-input', 'generation must be a non-empty string')
  }
  if (!isSafeNonNegativeInteger(request.seed) || request.seed > 0xffffffff) {
    fail('invalid-input', 'seed must be an unsigned 32-bit integer')
  }
  if (typeof request.clearanceM !== 'number' || !Number.isFinite(request.clearanceM)) {
    fail('invalid-input', 'clearanceM must be finite')
  }
  if (!Array.isArray(request.events)) fail('invalid-input', 'events must be an array')
  const budget = request.projectedBudget
  if (!isRecord(budget) || !isSafeNonNegativeInteger(budget.width) || budget.width < 1
    || !isSafeNonNegativeInteger(budget.height) || budget.height < 1) {
    fail('invalid-input', 'projectedBudget.width and height must be positive safe integers')
  }
  for (const [key, value] of [
    ['minVisiblePx', budget.minVisiblePx],
    ['maxTargetParts', budget.maxTargetParts],
    ['maxTargetFaces', budget.maxTargetFaces],
    ['maxProposals', budget.maxProposals],
  ] as const) {
    if (value !== undefined && (!Number.isFinite(value) || value < 0 || !Number.isSafeInteger(Math.floor(value)))) {
      fail('invalid-input', `projectedBudget.${key} must be finite and >= 0`)
    }
  }
  return auth.role
}

function checkFresh(
  request: CinematicSurfaceDetailRequest,
  options: CinematicFindingRoutingOptions,
): void {
  if (options.signal?.aborted) fail('cancelled', 'Cinematic finding routing cancelled')
  if (options.expectedRevision !== undefined && options.expectedRevision !== request.baseRevision) {
    fail('stale-revision', 'Cinematic finding routing revision is stale')
  }
  if (options.isCurrent !== undefined && !options.isCurrent()) {
    fail('stale-revision', 'Cinematic finding routing is stale (revision moved on)')
  }
}

// ---------------------------------------------------------------------------
// Main routing entry point
// ---------------------------------------------------------------------------

interface DedupEvent {
  event: DiagnosticEventRow
  joined: JoinedA6
}

function deduplicateEvents(
  events: readonly DiagnosticEventRow[],
  findings: readonly ShotAnalysisFinding[],
  samples: readonly ShotAnalysisSample[],
): DedupEvent[] {
  const byEvidenceKey = new Map<string, DedupEvent>()
  for (const event of events) {
    const shotKey = eventShotKey(event)
    const evidenceKey = evidenceKeyFor(event.key, shotKey)
    const existing = byEvidenceKey.get(evidenceKey)
    if (existing === undefined) {
      byEvidenceKey.set(evidenceKey, { event: { ...event }, joined: joinShotAnalysis(event, findings, samples) })
      continue
    }
    // Merge duplicates deterministically: keep the higher-severity/worst
    // observation and union bounded observed frames.
    const keepEvent = event.severityRank > existing.event.severityRank
      || (event.severityRank === existing.event.severityRank
        && (event.worstFrame ?? Number.POSITIVE_INFINITY) <= (existing.event.worstFrame ?? Number.POSITIVE_INFINITY))
      ? event : existing.event
    const mergedFrames = [...existing.event.observedFrames, ...event.observedFrames]
    const dedupFrames = [...new Set(mergedFrames)].sort((a, b) => a - b)
    existing.event = {
      ...keepEvent,
      observedFrames: dedupFrames.slice(0, MAX_FINDING_ROUTING_OBSERVED_FRAMES),
      observedCount: Math.max(existing.event.observedCount, event.observedCount),
      firstFrame: existing.event.firstFrame !== null && event.firstFrame !== null
        ? Math.min(existing.event.firstFrame, event.firstFrame)
        : keepEvent.firstFrame,
      lastFrame: existing.event.lastFrame !== null && event.lastFrame !== null
        ? Math.max(existing.event.lastFrame, event.lastFrame)
        : keepEvent.lastFrame,
    }
    const joined = joinShotAnalysis(existing.event, findings, samples)
    existing.joined = {
      findings: joined.findings,
      sampleIds: joined.sampleIds,
      outputIndices: joined.outputIndices,
      beatIds: joined.beatIds,
      shotIds: joined.shotIds,
      cameraIds: joined.cameraIds,
    }
  }
  return [...byEvidenceKey.values()]
}

function makeUnassignedRoute(input: {
  findingKey: string
  findingClass: string
  shotKey: string | null
  targetSet: CinematicFindingTargetSet
  evidence: CinematicFindingEvidence
  priority: CinematicFindingPriority | null
  reason: string
}): CinematicFindingRoute {
  return {
    key: routeKeyFor(input.findingKey, input.shotKey, 'unassigned', 'no-execution'),
    findingKey: input.findingKey,
    findingClass: input.findingClass,
    shotKey: input.shotKey,
    evidenceKey: evidenceKeyFor(input.findingKey, input.shotKey),
    role: 'unassigned',
    unassignedReason: input.reason,
    targetSet: input.targetSet,
    evidence: input.evidence,
    priority: input.priority,
    proposal: null,
    recheck: {
      shotKey: input.shotKey,
      cameraId: input.evidence.cameraId,
      clipId: input.evidence.clipId,
      worstFrame: input.evidence.worstFrame,
      targetIds: input.targetSet.partIds.slice(0, MAX_FINDING_ROUTING_HANDOFF_IDS),
      instruction: `Unassigned (${input.reason}); supply complete, non-conflicting evidence before routing.`,
    },
  }
}

/**
 * Route bounded G3 diagnostic events (joined with A6 shot-analysis findings
 * and A1 target sets) to owning specialist roles as **proposals only**.
 */
export function routeCinematicFindings(
  request: CinematicSurfaceDetailRequest,
  options: CinematicFindingRoutingOptions = {},
): CinematicFindingRoutingResult {
  const requestingRole = validateRequest(request)
  checkFresh(request, options)

  const regions = request.shotRegions ?? []
  const regionByShot = new Map(regions.map((region) => [region.shotKey, region]))
  const findings = request.shotAnalysisFindings ?? []
  const samples = request.shotAnalysisSamples ?? []
  const conflicts = request.conflicts ?? []
  const incompleteReasons: string[] = []
  const routes: CinematicFindingRoute[] = []
  let suppressedCount = 0

  if (regions.length === 0) {
    incompleteReasons.push('no-selected-shot-regions')
  }
  if (request.resolvedBindingTargets !== undefined && request.resolvedBindingTargets !== null
    && request.resolvedBindingTargets.unresolvedReferences.length > 0) {
    incompleteReasons.push('a1-unresolved-references')
  }

  const deduped = deduplicateEvents(request.events, findings, samples)
  for (const { event, joined } of deduped) {
    checkFresh(request, options)
    const shotKey = eventShotKey(event)
    const region = shotKey !== null ? regionByShot.get(shotKey) ?? null : null
    const targetSet = resolveTargetSet({ event, region, request })
    const evidenceNotes: string[] = []
    const evidence: CinematicFindingEvidence = {
      kind: 'geometric',
      appearanceMeasured: false,
      source: joined.findings.length > 0 ? 'G3+A6' : 'G3-diagnostics',
      shotKey,
      cameraId: event.cameraId ?? region?.cameraId ?? null,
      clipId: event.clipId ?? region?.clipId ?? null,
      sampleKind: event.sampleKind,
      worstFrame: event.worstFrame,
      firstFrame: event.firstFrame,
      lastFrame: event.lastFrame,
      observedFrames: event.observedFrames.slice(0, MAX_FINDING_ROUTING_OBSERVED_FRAMES),
      observedCount: event.observedCount,
      thresholdPx: event.thresholdPx,
      thresholdNdc: event.thresholdNdc,
      measuredAtWorst: { ...event.measurements.atWorst },
      witnessPoint: event.witnessPoint === null ? null : { ...event.witnessPoint },
      sampleIds: joined.sampleIds,
      outputIndices: joined.outputIndices,
      beatIds: joined.beatIds,
      joinedFindingIds: sortedUnique(joined.findings.map((f) => f.id)),
      evidenceNotes,
    }

    const basePriority = priorityOf(event, scoreForEvent(event), 0)
    const emitUnassigned = (reason: string, priority: CinematicFindingPriority | null = basePriority): void => {
      evidenceNotes.push(reason)
      routes.push(makeUnassignedRoute({
        findingKey: event.key,
        findingClass: event.class,
        shotKey,
        targetSet,
        evidence,
        priority,
        reason,
      }))
    }

    // 1. Explicit conflicts never get resolved silently.
    const conflict = conflicts.find((c) => c.findingKey === event.key
      && (c.shotKey === undefined || c.shotKey === null || c.shotKey === shotKey))
    if (conflict !== undefined) {
      emitUnassigned(conflict.reason)
      suppressedCount += 1
      continue
    }
    // 2. Selected shot-region evidence must agree with the finding.
    if (regions.length === 0) {
      emitUnassigned('outside-selected-shot-regions')
      suppressedCount += 1
      continue
    }
    if (shotKey !== null && region === null) {
      emitUnassigned('missing-selected-shot-region')
      suppressedCount += 1
      continue
    }
    if (region !== null && event.cameraId !== null && region.cameraId !== undefined
      && region.cameraId !== null && event.cameraId !== region.cameraId) {
      emitUnassigned('conflicting-shot-camera')
      suppressedCount += 1
      continue
    }
    if (region !== null && event.clipId !== null && region.clipId !== undefined
      && region.clipId !== null && event.clipId !== region.clipId) {
      emitUnassigned('conflicting-shot-clip')
      suppressedCount += 1
      continue
    }
    // 3. Missing required sample evidence.
    if (event.sampleKind === 'clip' && event.worstFrame === null) {
      emitUnassigned('missing-frame-evidence')
      suppressedCount += 1
      continue
    }
    if (targetSet.partIds.length === 0) {
      emitUnassigned('no-explicit-visible-targets')
      suppressedCount += 1
      continue
    }
    // 4. Hidden low-value detail stays out of scope (named, never silent).
    const rule = CLASS_ROUTING[event.class]
    const minVisiblePx = request.projectedBudget.minVisiblePx
    if (rule === undefined) {
      emitUnassigned('unknown-finding-class')
      suppressedCount += 1
      continue
    }
    if (rule.requiresCamera === true && evidence.cameraId === null && shotKey === null) {
      emitUnassigned('missing-shot-camera-evidence')
      suppressedCount += 1
      continue
    }
    const projectedWidthPx = event.thresholdPx === null
      && ['minCrossSectionWidthPx', 'projectedThicknessPx', 'overallWidthPx']
        .map((key) => event.measurements.atWorst[key])
        .find((value) => typeof value === 'number' && Number.isFinite(value))
    if (minVisiblePx !== undefined && typeof projectedWidthPx === 'number'
      && event.candidate === true && event.defectClaim === false
      && projectedWidthPx < minVisiblePx) {
      emitUnassigned('hidden-low-value-detail-out-of-scope')
      suppressedCount += 1
      continue
    }

    const seenRouteKeys = new Set<string>()
    const addRoute = (specName: string, overrideWorstFrame: number | null = null): void => {
      const spec = PROPOSAL_OPERATION_BY_NAME.get(specName)
      if (spec === undefined) {
        emitUnassigned('unknown-proposal-operation')
        return
      }
      const worstFrame = overrideWorstFrame ?? event.worstFrame
      const proposal = buildProposal({
        spec,
        request,
        requestingRole,
        findingKey: event.key,
        shotKey,
        targetSet,
        worstFrame,
        unsafeNearSurface: rule.unsafeNearSurface === true,
        verificationCriterion: rule.verificationCriterion,
      })
      if (proposal === null) {
        emitUnassigned('role-command-not-authorized')
        return
      }
      const key = routeKeyFor(event.key, shotKey, spec.ownerRole, spec.operation)
      if (seenRouteKeys.has(key)) return
      seenRouteKeys.add(key)
      const priorityWithFrame: CinematicFindingPriority = {
        ...basePriority,
        worstFrame,
      }
      routes.push({
        key,
        findingKey: event.key,
        findingClass: event.class,
        shotKey,
        evidenceKey: evidenceKeyFor(event.key, shotKey),
        role: spec.ownerRole,
        unassignedReason: null,
        targetSet: {
          ...targetSet,
          partIds: [...targetSet.partIds],
          faceIds: [...targetSet.faceIds],
          textureIds: [...targetSet.textureIds],
          materialIds: [...targetSet.materialIds],
          ownerNodeIds: [...targetSet.ownerNodeIds],
          subjectNodeIds: [...targetSet.subjectNodeIds],
          affectedNodeIds: [...targetSet.affectedNodeIds],
          excludedIds: [...targetSet.excludedIds],
        },
        evidence: {
          ...evidence,
          kind: rule.evidenceKind,
          worstFrame,
          observedFrames: [...evidence.observedFrames],
          measuredAtWorst: { ...evidence.measuredAtWorst },
          sampleIds: [...evidence.sampleIds],
          outputIndices: [...evidence.outputIndices],
          beatIds: [...evidence.beatIds],
          joinedFindingIds: [...evidence.joinedFindingIds],
          evidenceNotes: [...evidence.evidenceNotes],
        },
        priority: priorityWithFrame,
        proposal,
        recheck: {
          shotKey,
          cameraId: evidence.cameraId,
          clipId: evidence.clipId,
          worstFrame,
          targetIds: targetSet.partIds.slice(0, MAX_FINDING_ROUTING_HANDOFF_IDS),
          instruction: `Recheck the exact target set at ${worstFrame === null ? 'rest' : `frame ${worstFrame}`} in ${shotKey ?? 'the pinned camera'}; one undo per owning-role transaction.`,
        },
      })
    }

    for (const operation of rule.operations) {
      // Camera-dependent secondary ops require explicit camera evidence.
      if (operation === 'adjust-shot-framing' && evidence.cameraId === null) continue
      addRoute(operation)
    }

    // 5. Moving-panel/motion worst frame joins A6 impact and routes to
    // animation. A static detail can also have a worst frame from camera
    // motion, so motion is never inferred from frame spread alone.
    const motionFindings = joined.findings.filter((f) => A6_FINDING_OPERATION[f.kind] === 'inspect-moving-panel-keys'
      && f.suggestedOwner === 'animation')
    const declaredMoving = new Set(request.movingSubjectIds ?? [])
    const movingPanel = targetSet.partIds.some((id) => declaredMoving.has(id))
    if (motionFindings.length > 0 || movingPanel) {
      const worstMotion = motionFindings.length > 0
        ? motionFindings.reduce((worst, f) => f.sourceFrame > worst.sourceFrame ? f : worst).sourceFrame
        : event.worstFrame
      addRoute('inspect-moving-panel-keys', worstMotion)
    }
    // 6. A6 cinematographer/sequence-director findings join by stable ID/time.
    for (const finding of joined.findings) {
      const op = A6_FINDING_OPERATION[finding.kind]
      if (op === undefined || op === 'inspect-moving-panel-keys') continue
      if (op === 'adjust-shot-framing'
        && (finding.suggestedOwner !== 'cinematographer' || evidence.cameraId === null)) continue
      if (op === 'retime-sequence' && finding.suggestedOwner !== 'sequence-director') continue
      if (op === 'verify-independent-evidence' && finding.suggestedOwner !== 'reviewer') continue
      addRoute(op, finding.sourceFrame)
    }
  }

  // Deterministic ordering: priority score descending, then stable key.
  routes.sort((a, b) => {
    const sa = a.priority?.score ?? -1
    const sb = b.priority?.score ?? -1
    if (sa !== sb) return sb - sa
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
  })
  const maxProposals = request.projectedBudget.maxProposals
  if (maxProposals !== undefined) {
    let actionable = 0
    for (const route of routes) {
      if (route.role === 'unassigned') continue
      if (actionable >= maxProposals) {
        const replacement = makeUnassignedRoute({
          findingKey: route.findingKey,
          findingClass: route.findingClass,
          shotKey: route.shotKey,
          targetSet: route.targetSet,
          evidence: route.evidence,
          priority: route.priority,
          reason: 'proposal-budget-exceeded',
        })
        const index = routes.indexOf(route)
        routes[index] = replacement
        suppressedCount += 1
      } else {
        actionable += 1
      }
    }
    routes.sort((a, b) => {
      const sa = a.priority?.score ?? -1
      const sb = b.priority?.score ?? -1
      if (sa !== sb) return sb - sa
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
    })
  }
  routes.forEach((route, index) => {
    if (route.priority !== null) route.priority.rank = index + 1
  })

  const counts: CinematicFindingRoutingCounts = {
    total: routes.length,
    byRole: {},
    byClass: {},
    actionableCount: 0,
    unassignedCount: 0,
  }
  for (const route of routes) {
    counts.byRole[route.role] = (counts.byRole[route.role] ?? 0) + 1
    counts.byClass[route.findingClass] = (counts.byClass[route.findingClass] ?? 0) + 1
    if (route.role === 'unassigned') counts.unassignedCount += 1
    else counts.actionableCount += 1
  }
  return {
    kind: 'cinematic-finding-routing',
    version: CINEMATIC_ROUTING_VERSION,
    revision: request.baseRevision,
    generation: request.generation,
    requestingRole,
    operation: CINEMATIC_ROUTING_OPERATION,
    status: 'proposal-only',
    routes,
    total: routes.length,
    counts,
    coverage: {
      status: incompleteReasons.length > 0 || suppressedCount > 0 ? 'incomplete' : 'complete',
      incompleteReasons,
      suppressedCount,
    },
    authorization: {
      status: 'proposal-only',
      requestingRole,
      writesPerformed: false,
      rawEditBatchIncluded: false,
      fileOrExportOps: false,
      directorMeshRightsGranted: false,
    },
    nextCursor: null,
  }
}

// ---------------------------------------------------------------------------
// Paged read-only handoff for existing review tools
// ---------------------------------------------------------------------------

export interface CinematicFindingRoutingPageInput {
  result: CinematicFindingRoutingResult
  cursor?: { revision: number; offset: number } | null
  pageSize?: number
  role?: CinematicRoutingRole
  unassignedOnly?: boolean
}

export function pageCinematicFindingRoutes(
  input: CinematicFindingRoutingPageInput,
): CinematicFindingRoutingPage {
  const { result } = input
  if (input.cursor !== undefined && input.cursor !== null
    && input.cursor.revision !== result.revision) {
    fail('stale-revision', 'Routing cursor revision does not match the result revision')
  }
  const rawPageSize = input.pageSize ?? MAX_FINDING_ROUTING_PAGE_ROWS
  if (!Number.isFinite(rawPageSize) || rawPageSize < 1) {
    fail('invalid-input', 'pageSize must be finite and >= 1')
  }
  const pageSize = Math.min(MAX_FINDING_ROUTING_PAGE_ROWS, Math.floor(rawPageSize))
  let offset = 0
  if (input.cursor !== undefined && input.cursor !== null) {
    if (!isSafeNonNegativeInteger(input.cursor.offset)) {
      fail('invalid-input', 'cursor offset must be a non-negative safe integer')
    }
    offset = input.cursor.offset
  }
  const filtered = result.routes.filter((route) => {
    if (input.role !== undefined && route.role !== input.role) return false
    if (input.unassignedOnly === true && route.role !== 'unassigned') return false
    return true
  })
  const rows = filtered.slice(offset, offset + pageSize)
  const nextOffset = offset + rows.length
  return {
    kind: 'cinematic-finding-routing-page',
    version: CINEMATIC_ROUTING_VERSION,
    revision: result.revision,
    rows,
    total: filtered.length,
    counts: {
      total: filtered.length,
      byRole: filtered.reduce<Record<string, number>>((acc, route) => {
        acc[route.role] = (acc[route.role] ?? 0) + 1
        return acc
      }, {}),
      byClass: filtered.reduce<Record<string, number>>((acc, route) => {
        acc[route.findingClass] = (acc[route.findingClass] ?? 0) + 1
        return acc
      }, {}),
      actionableCount: filtered.filter((route) => route.role !== 'unassigned').length,
      unassignedCount: filtered.filter((route) => route.role === 'unassigned').length,
    },
    coverage: result.coverage,
    nextCursor: nextOffset < filtered.length
      ? { revision: result.revision, offset: nextOffset }
      : null,
  }
}

/**
 * Project routing rows into bounded read-only handoff rows compatible with
 * `review_model` visibility checks (`targetIds` <= 16), `focusIds`,
 * `detailPairs` and `specialist_review` verdict routing fields.
 */
export function toFindingRoutingHandoffRows(
  result: CinematicFindingRoutingResult,
): CinematicFindingHandoffRow[] {
  return result.routes.slice(0, MAX_FINDING_ROUTING_ROWS).map((route) => {
    const detailPairs: Array<{ detailId: string; supportId: string }> = []
    if (route.targetSet.partIds.length === 2) {
      detailPairs.push({
        detailId: route.targetSet.partIds[0],
        supportId: route.targetSet.partIds[1],
      })
    }
    return {
      key: route.key,
      findingKey: route.findingKey,
      findingClass: route.findingClass,
      revision: result.revision,
      shotKey: route.shotKey,
      cameraId: route.recheck.cameraId,
      clipId: route.recheck.clipId,
      frame: route.recheck.worstFrame,
      suggestedOwnerRole: route.role,
      unassignedReason: route.unassignedReason,
      evidenceKind: route.evidence.kind,
      appearanceMeasured: false,
      priorityRank: route.priority?.rank ?? null,
      targetIds: route.recheck.targetIds.slice(0, MAX_FINDING_ROUTING_HANDOFF_IDS),
      focusIds: route.targetSet.faceIds.slice(0, MAX_FINDING_ROUTING_HANDOFF_IDS),
      detailPairs,
      materialIds: route.targetSet.materialIds.slice(0, MAX_FINDING_ROUTING_HANDOFF_IDS),
      excludedIds: route.targetSet.excludedIds.slice(0, MAX_FINDING_ROUTING_HANDOFF_IDS),
      proposalOperation: route.proposal?.operation ?? null,
      plannedOperation: route.proposal?.plannedOperation ?? null,
      commandTypes: route.proposal?.commandTypes ?? [],
      verificationCriterion: route.proposal?.verificationCriterion ?? route.recheck.instruction,
      writesPerformed: false,
      approvalChanged: false,
      dataOnly: true,
    }
  })
}
