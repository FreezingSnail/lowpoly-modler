/**
 * A1 semantic cinematic bindings (lowpoly-modler-5pss.4.1).
 *
 * Opt-in `modlerCinematic` v1 annotations ride the existing bounded node
 * extras mechanism (`extras.modlerCinematic`, written through the whole-record
 * `set-metadata` command). This module is the read/resolve/merge core only:
 * it never edits a document and never executes anything an annotation says.
 * Imported prose elsewhere in extras (labels, names, notes) is inert data —
 * only a structurally valid `modlerCinematic` record creates a binding, and
 * even a valid binding only *resolves*; callers must select an explicit
 * stable target set (`resolveCinematicBindingTargetSet`) before any write.
 *
 * Discovery is paged and revision-bound, following
 * `src/scripting/gameAssetAuthoring.ts`: stale revisions/cursors and
 * cancellation fail closed, pages are at most
 * {@link CINEMATIC_BINDING_MAX_PAGE_ROWS} rows, and every row carries its
 * match reasons, unresolved references, duplicate/ambiguous links, cycles,
 * cue resolution and affected material consumers.
 *
 * Annotation writes go through {@link buildCinematicBindingSetMetadataCommand},
 * which validates a merge against the existing extras budgets (depth 8,
 * 16 KiB per record, 256 KiB per project — see `src/editor/document.ts`)
 * and preserves every other extras key, because `set-metadata` replaces
 * the node's entire record.
 *
 * Host wiring (a future shared-file change, not done here): register a
 * `cinematic-bindings` inspection query kind in `editDsl.ts`, dispatch it in
 * `liveEditorApi.ts`, and route duplicate-part/duplicate-group copies through
 * {@link remapCinematicBindingExtras} so clones do not inherit verbatim
 * owner/target ids. See `docs/planning/2026-12-24-cinematics/evidence/4.1.md`.
 */

import {
  cloneJsonRecord,
  documentMaterials,
  extrasByteLength,
  validateExtrasRecord,
  validateProjectExtras,
  type GroupRecord,
  type JsonRecord,
  type PartRecord,
  type ProjectDocument,
  type ValidationIssue,
} from '../editor/document'

/** Extras key carrying the v1 cinematic annotation. */
export const CINEMATIC_BINDING_KEY = 'modlerCinematic'
/** Supported annotation version. */
export const CINEMATIC_BINDING_VERSION = 1
/** Host page cap shared with every other paged inspection (64 rows). */
export const CINEMATIC_BINDING_MAX_PAGE_ROWS = 64
/** Maximum authored target ids on one annotation. */
export const CINEMATIC_BINDING_MAX_TARGET_IDS = 32
/** Maximum code points for role / cue / initialState text. */
export const CINEMATIC_BINDING_MAX_TEXT_CODEPOINTS = 120
/** Maximum length of a stable id reference (owner/target/cue). */
export const CINEMATIC_BINDING_MAX_ID_LENGTH = 128
/** Cap on top-level unresolved references returned for all matches. */
export const CINEMATIC_BINDING_MAX_UNRESOLVED_REFERENCES = 256

/** Stable-id grammar shared with the edit DSL (`stableId` schema kind). */
const STABLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/**
 * One validated `extras.modlerCinematic` record (version 1). `role` is
 * required intent text; every reference is a stable node/clip/marker id.
 * `initialState` is an inert label only — the evaluated timeline determines
 * actual state, and discovery reports disagreements instead of trusting it.
 *
 * `fixture` and `semanticId` are optional provenance fields written by the
 * I0 cinematic fixture (`src/editor/cinematicFixture.ts`): `fixture` names
 * the originating fixture/generator (e.g. `'cinematic-i0'`) and
 * `semanticId` is the fixture's stable semantic name for the node (e.g.
 * `'machine-hull'`, `'relay-group-01'`). They are bounded nonblank text,
 * carried verbatim by cloning/remapping, and exposed on discovery rows —
 * but they are never resolved as node references and never drive writes
 * (stable node ids do). Discovery can filter by `semanticId` for planning.
 */
export interface CinematicBindingAnnotation {
  version: typeof CINEMATIC_BINDING_VERSION
  role: string
  ownerId?: string
  targetIds?: string[]
  cueId?: string
  initialState?: string
  /** Provenance tag, e.g. the I0 fixture id `'cinematic-i0'`. */
  fixture?: string
  /** Fixture semantic name for the carrying node, e.g. `'machine-hull'`. */
  semanticId?: string
}

/** Caller-side annotation input; `version` defaults to 1 when omitted. */
export interface CinematicBindingAnnotationInput {
  version?: typeof CINEMATIC_BINDING_VERSION
  role: string
  ownerId?: string
  targetIds?: readonly string[]
  cueId?: string
  initialState?: string
  fixture?: string
  semanticId?: string
}

export interface CinematicBindingIssue {
  code: string
  path: string
  message: string
}

export type CinematicBindingErrorCode =
  | 'invalid-arguments'
  | 'invalid-annotation'
  | 'extras-invalid'
  | 'stale-revision'
  | 'cancelled'
  | 'unknown-node'
  | 'unknown-clip'
  | 'no-matches'
  | 'ambiguous'
  | 'selection-not-matched'
  | 'unresolved-reference'

export class CinematicBindingsError extends Error {
  readonly code: CinematicBindingErrorCode
  /** Validation issues when the failure is a malformed annotation/record. */
  readonly issues: CinematicBindingIssue[]
  /** Subject node ids involved (ambiguity / no-matches diagnostics). */
  readonly matchedNodeIds: string[]
  /** Unresolved references when a resolved-only selection was required. */
  readonly unresolvedReferences: CinematicBindingUnresolvedReference[]

  constructor(
    code: CinematicBindingErrorCode,
    message: string,
    detail: {
      issues?: CinematicBindingIssue[]
      matchedNodeIds?: string[]
      unresolvedReferences?: CinematicBindingUnresolvedReference[]
    } = {},
  ) {
    super(message)
    this.name = 'CinematicBindingsError'
    this.code = code
    this.issues = detail.issues ?? []
    this.matchedNodeIds = detail.matchedNodeIds ?? []
    this.unresolvedReferences = detail.unresolvedReferences ?? []
  }
}

export interface CinematicBindingUnresolvedReference {
  nodeId: string
  field: 'ownerId' | 'targetIds' | 'cueId'
  referencedId: string
}

export type CinematicBindingCueResolutionKind =
  | 'clip'
  | 'marker-id'
  | 'marker-name'

export interface CinematicBindingCueResolution {
  cueId: string
  resolved: boolean
  /** 'clip' when cueId names the sequence clip itself. */
  kind: CinematicBindingCueResolutionKind | null
  /** Clip the cue resolved in (the requested sequence, when scoped). */
  clipId: string | null
  markerId: string | null
  frame: number | null
  /** True when more than one clip/marker could satisfy the cue. */
  ambiguous: boolean
}

export interface CinematicBindingRow {
  nodeId: string
  nodeKind: 'part' | 'group'
  name: string
  /** Validated annotation clone, or null (absent, explicit-only, invalid). */
  annotation: CinematicBindingAnnotation | null
  /** False only when a `modlerCinematic` key is present but invalid. */
  valid: boolean
  issues: CinematicBindingIssue[]
  /** Why this row matched, e.g. `role-match`, `explicit-node-id`. */
  reasons: string[]
  /** Claimed links (raw strings from the annotation, diagnostics only). */
  role: string | null
  ownerId: string | null
  targetIds: string[]
  cueId: string | null
  initialState: string | null
  /** Claimed provenance fields (raw strings; never resolved as nodes). */
  fixture: string | null
  semanticId: string | null
  /** Resolved owner node, or null when absent/unresolved. */
  owner: { nodeId: string; nodeKind: 'part' | 'group'; name: string } | null
  /** Claimed targets that exist as nodes, annotation order, de-duplicated. */
  resolvedTargetIds: string[]
  unresolvedTargetIds: string[]
  duplicateTargetIds: string[]
  unresolvedReferences: CinematicBindingUnresolvedReference[]
  cue: CinematicBindingCueResolution | null
  /**
   * Other subject nodes sharing this binding's identity
   * (role + ownerId + cueId). Non-empty means a role/owner query is
   * ambiguous and writes need an explicit subject selection.
   */
  ambiguousWithNodeIds: string[]
  /** Nodes in a directed owner/target cycle through this subject. */
  cycleNodeIds: string[]
  /** Resolvable material ids on the subject and its resolved targets. */
  materialIds: string[]
  /** Every part consuming any of `materialIds` (shared-consumer warning). */
  materialConsumerPartIds: string[]
  /** Explicit stable set a write would touch: subject, owner, targets. */
  affectedNodeIds: string[]
  animatedInSequence: boolean
  /** Inert-label disagreements, e.g. `initial-state-off-but-animated`. */
  disagreements: string[]
}

export interface CinematicBindingAmbiguityGroup {
  role: string | null
  ownerId: string | null
  cueId: string | null
  nodeIds: string[]
}

export interface CinematicBindingDiscovery {
  kind: 'cinematic-bindings'
  revision: number
  /** Total matched rows before paging. */
  matchCount: number
  totals: {
    partCount: number
    groupCount: number
    clipCount: number
    /** Nodes carrying a `modlerCinematic` key (valid or invalid). */
    annotatedNodeCount: number
    invalidAnnotationCount: number
  }
  items: CinematicBindingRow[]
  /** Unresolved references across all matches (capped, see flag). */
  unresolvedReferences: CinematicBindingUnresolvedReference[]
  unresolvedReferencesTruncated: boolean
  /** Duplicate-identity groups (size > 1) among the matches. */
  ambiguities: CinematicBindingAmbiguityGroup[]
  nextCursor: { revision: number; offset: number } | null
}

export interface CinematicBindingTargetSet {
  revision: number
  /** Selected subject nodes, document order. */
  subjectNodeIds: string[]
  /** Explicit selection the caller supplied, or null when unambiguous. */
  explicitNodeIds: string[] | null
  /** Union of resolved targets, first-appearance authored order. */
  targetNodeIds: string[]
  ownerNodeIds: string[]
  cueIds: string[]
  unresolvedReferences: CinematicBindingUnresolvedReference[]
  /** Unselected matches sharing a selected subject's identity. */
  ambiguousNodeIds: string[]
  cycles: Array<{ nodeIds: string[] }>
  materialIds: string[]
  materialConsumerPartIds: string[]
  /** Subjects + owners + targets, de-duplicated in that order. */
  affectedNodeIds: string[]
}

export interface CinematicBindingQueryOptions {
  /** Exact role text filter. */
  role?: string
  /** Exact claimed ownerId filter. */
  ownerId?: string
  /** Bindings whose claimed targetIds include this node id. */
  targetId?: string
  /** Exact claimed cueId filter. */
  cueId?: string
  /** Exact claimed semanticId provenance filter (e.g. I0 fixture subjects). */
  semanticId?: string
  /**
   * Sequence (clip) scoping cue resolution and animated-state checks.
   * Must name an existing clip; an unknown id fails closed.
   */
  sequenceId?: string
  /** Single subject node filter. */
  nodeId?: string
  /**
   * Explicit stable subject ids. Visible even without any annotation, so
   * old scenes can resolve subjects with zero metadata edits.
   */
  nodeIds?: readonly string[]
  /** Pinned revision the caller planned against; mismatch rejects stale. */
  expectedRevision?: number
  cursor?: { revision: number; offset: number }
  signal?: AbortSignal
  /** False once the caller's generation moved on (stale rejection). */
  isCurrent?: () => boolean
}

export interface ResolveCinematicBindingTargetSetOptions {
  role?: string
  ownerId?: string
  targetId?: string
  cueId?: string
  semanticId?: string
  sequenceId?: string
  /**
   * Explicit subject selection. Required when the filters match more than
   * one subject; each id must be among the matches.
   */
  nodeIds?: readonly string[]
  /** When true, any unresolved reference on a selected row rejects. */
  requireResolved?: boolean
  expectedRevision?: number
  signal?: AbortSignal
  isCurrent?: () => boolean
}

// ---------------------------------------------------------------------------
// Validation / parsing
// ---------------------------------------------------------------------------

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function codePointLength(text: string): number {
  return [...text].length
}

function isBoundedText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.trim() === value &&
    codePointLength(value) <= CINEMATIC_BINDING_MAX_TEXT_CODEPOINTS
  )
}

function isStableId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= CINEMATIC_BINDING_MAX_ID_LENGTH &&
    STABLE_ID_PATTERN.test(value)
  )
}

const BINDING_KEYS = [
  'version', 'role', 'ownerId', 'targetIds', 'cueId', 'initialState',
  // I0 fixture provenance (coordinator shape reconciliation, phase 1):
  // optional bounded text carried verbatim, never resolved as references.
  'fixture', 'semanticId',
] as const

/**
 * Validate one annotation value structurally: plain record, exact keys
 * (including the optional `fixture`/`semanticId` provenance fields),
 * version 1, nonblank bounded role, stable owner/target/cue ids, at most
 * {@link CINEMATIC_BINDING_MAX_TARGET_IDS} distinct targets, bounded
 * initialState/fixture/semanticId. Reference *existence* is a discovery concern, not checked
 * here (a dangling target is valid data with an unresolved reference).
 */
export function validateCinematicBinding(
  value: unknown,
  path: string = CINEMATIC_BINDING_KEY,
): CinematicBindingIssue[] {
  const issues: CinematicBindingIssue[] = []
  const push = (code: string, issuePath: string, message: string): void => {
    issues.push({ code, path: issuePath, message })
  }
  if (!isPlainRecord(value)) {
    push('invalid-annotation', path, 'expected a modlerCinematic object record')
    return issues
  }
  for (const key of Object.keys(value)) {
    if (!(BINDING_KEYS as readonly string[]).includes(key)) {
      push('unknown-field', `${path}.${key}`, `unknown modlerCinematic field "${key}"`)
    }
  }
  if (!('version' in value)) {
    push('missing-field', `${path}.version`, 'modlerCinematic.version is required')
  } else if (value.version !== CINEMATIC_BINDING_VERSION) {
    push('invalid-version', `${path}.version`, `modlerCinematic.version must be ${CINEMATIC_BINDING_VERSION}`)
  }
  if (!('role' in value)) {
    push('missing-field', `${path}.role`, 'modlerCinematic.role is required')
  } else if (!isBoundedText(value.role)) {
    push(
      'invalid-role',
      `${path}.role`,
      `modlerCinematic.role must be a nonblank string of at most ${CINEMATIC_BINDING_MAX_TEXT_CODEPOINTS} code points with no surrounding whitespace`,
    )
  }
  if ('ownerId' in value && !isStableId(value.ownerId)) {
    push('invalid-id', `${path}.ownerId`, 'modlerCinematic.ownerId must be a stable id')
  }
  if ('targetIds' in value) {
    const targetIds = value.targetIds
    if (!Array.isArray(targetIds)) {
      push('invalid-target-ids', `${path}.targetIds`, 'modlerCinematic.targetIds must be an array of stable ids')
    } else {
      if (targetIds.length > CINEMATIC_BINDING_MAX_TARGET_IDS) {
        push(
          'targets-too-many',
          `${path}.targetIds`,
          `modlerCinematic.targetIds allows at most ${CINEMATIC_BINDING_MAX_TARGET_IDS} entries`,
        )
      }
      const seen = new Set<string>()
      targetIds.forEach((entry, index) => {
        if (!isStableId(entry)) {
          push('invalid-id', `${path}.targetIds[${index}]`, 'modlerCinematic target id must be a stable id')
        } else if (seen.has(entry)) {
          push('duplicate-target-id', `${path}.targetIds[${index}]`, `duplicate modlerCinematic target id "${entry}"`)
        } else {
          seen.add(entry)
        }
      })
    }
  }
  if ('cueId' in value && !isStableId(value.cueId)) {
    push('invalid-id', `${path}.cueId`, 'modlerCinematic.cueId must be a stable id')
  }
  if ('initialState' in value && !isBoundedText(value.initialState)) {
    push(
      'invalid-initial-state',
      `${path}.initialState`,
      `modlerCinematic.initialState must be a nonblank string of at most ${CINEMATIC_BINDING_MAX_TEXT_CODEPOINTS} code points with no surrounding whitespace`,
    )
  }
  if ('fixture' in value && !isBoundedText(value.fixture)) {
    push(
      'invalid-fixture',
      `${path}.fixture`,
      `modlerCinematic.fixture must be a nonblank string of at most ${CINEMATIC_BINDING_MAX_TEXT_CODEPOINTS} code points with no surrounding whitespace`,
    )
  }
  if ('semanticId' in value && !isBoundedText(value.semanticId)) {
    push(
      'invalid-semantic-id',
      `${path}.semanticId`,
      `modlerCinematic.semanticId must be a nonblank string of at most ${CINEMATIC_BINDING_MAX_TEXT_CODEPOINTS} code points with no surrounding whitespace`,
    )
  }
  return issues
}

/**
 * Parse a raw annotation value into a normalized clone, or null with the
 * issues that rejected it. Never coerces prose: a string targetIds, a
 * numeric role or a future version yields null, not a best-effort binding.
 */
export function readCinematicBindingAnnotation(
  value: unknown,
  path: string = CINEMATIC_BINDING_KEY,
): { annotation: CinematicBindingAnnotation | null; issues: CinematicBindingIssue[] } {
  const issues = validateCinematicBinding(value, path)
  if (issues.length > 0 || !isPlainRecord(value)) {
    return { annotation: null, issues }
  }
  const record = value as Record<string, unknown>
  const annotation: CinematicBindingAnnotation = {
    version: CINEMATIC_BINDING_VERSION,
    role: record.role as string,
    ...(record.ownerId !== undefined ? { ownerId: record.ownerId as string } : {}),
    ...(record.targetIds !== undefined ? { targetIds: [...(record.targetIds as string[])] } : {}),
    ...(record.cueId !== undefined ? { cueId: record.cueId as string } : {}),
    ...(record.initialState !== undefined ? { initialState: record.initialState as string } : {}),
    ...(record.fixture !== undefined ? { fixture: record.fixture as string } : {}),
    ...(record.semanticId !== undefined ? { semanticId: record.semanticId as string } : {}),
  }
  return { annotation, issues: [] }
}

/** Validated annotation carried by one extras record, or null. */
export function cinematicBindingOf(
  extras: JsonRecord | null | undefined,
): CinematicBindingAnnotation | null {
  if (extras === undefined || extras === null) {
    return null
  }
  return readCinematicBindingAnnotation(extras[CINEMATIC_BINDING_KEY]).annotation
}

/** Clone one annotation (arrays copied; optionals kept exact). */
export function cloneCinematicBindingAnnotation(
  annotation: CinematicBindingAnnotation,
): CinematicBindingAnnotation {
  return {
    version: CINEMATIC_BINDING_VERSION,
    role: annotation.role,
    ...(annotation.ownerId !== undefined ? { ownerId: annotation.ownerId } : {}),
    ...(annotation.targetIds !== undefined ? { targetIds: [...annotation.targetIds] } : {}),
    ...(annotation.cueId !== undefined ? { cueId: annotation.cueId } : {}),
    ...(annotation.initialState !== undefined ? { initialState: annotation.initialState } : {}),
    ...(annotation.fixture !== undefined ? { fixture: annotation.fixture } : {}),
    ...(annotation.semanticId !== undefined ? { semanticId: annotation.semanticId } : {}),
  }
}

function normalizeBindingInput(
  input: CinematicBindingAnnotationInput,
): { annotation: CinematicBindingAnnotation | null; issues: CinematicBindingIssue[] } {
  const candidate: Record<string, unknown> = {
    version: input.version ?? CINEMATIC_BINDING_VERSION,
    role: input.role,
    ...(input.ownerId !== undefined ? { ownerId: input.ownerId } : {}),
    ...(input.targetIds !== undefined ? { targetIds: [...input.targetIds] } : {}),
    ...(input.cueId !== undefined ? { cueId: input.cueId } : {}),
    ...(input.initialState !== undefined ? { initialState: input.initialState } : {}),
    ...(input.fixture !== undefined ? { fixture: input.fixture } : {}),
    ...(input.semanticId !== undefined ? { semanticId: input.semanticId } : {}),
  }
  return readCinematicBindingAnnotation(candidate)
}

// ---------------------------------------------------------------------------
// Merge (set-metadata replaces the whole record)
// ---------------------------------------------------------------------------

function toBindingIssues(issues: ValidationIssue[]): CinematicBindingIssue[] {
  return issues.map((issue) => ({ code: 'extras-invalid', path: issue.path, message: issue.message }))
}

/**
 * Validate a whole extras record for a `set-metadata` write carrying a
 * cinematic annotation: the shared B3 budgets (depth 8, 16 KiB) plus the
 * reserved top-level `_` prefix rule the DSL enforces on set-metadata.
 */
function validateMergedExtrasRecord(record: JsonRecord): CinematicBindingIssue[] {
  const issues = toBindingIssues(validateExtrasRecord(record, 'extras'))
  for (const key of Object.keys(record)) {
    if (key.startsWith('_')) {
      issues.push({
        code: 'extras-invalid',
        path: `extras.${key}`,
        message: 'top-level extras keys starting with "_" are reserved',
      })
    }
  }
  return issues
}

/**
 * Merge an annotation into an existing extras record, preserving every
 * other key (deep-cloned). `annotation: null` removes only the
 * `modlerCinematic` key; when nothing else remains the result is null
 * (clear the record). Throws {@link CinematicBindingsError} when the
 * annotation or the merged record is invalid — nothing is half-merged.
 */
export function mergeCinematicBindingIntoExtras(
  existingExtras: JsonRecord | null | undefined,
  annotation: CinematicBindingAnnotationInput | null,
): JsonRecord | null {
  const existing = existingExtras ?? {}
  if (!isPlainRecord(existing)) {
    throw new CinematicBindingsError('extras-invalid', 'existing extras must be an object record', {
      issues: [{ code: 'extras-invalid', path: 'extras', message: 'expected an extras object record' }],
    })
  }
  let normalized: CinematicBindingAnnotation | null = null
  if (annotation !== null) {
    const parsed = normalizeBindingInput(annotation)
    if (parsed.annotation === null) {
      throw new CinematicBindingsError('invalid-annotation', 'modlerCinematic annotation is invalid', {
        issues: parsed.issues,
      })
    }
    normalized = parsed.annotation
  }
  const merged = cloneJsonRecord(existing)
  if (normalized === null) {
    delete merged[CINEMATIC_BINDING_KEY]
  } else {
    merged[CINEMATIC_BINDING_KEY] = cloneCinematicBindingAnnotation(normalized) as unknown as JsonRecord[string]
  }
  if (Object.keys(merged).length === 0) {
    return null
  }
  const issues = validateMergedExtrasRecord(merged)
  if (issues.length > 0) {
    throw new CinematicBindingsError('extras-invalid', 'merged extras record is invalid', { issues })
  }
  return merged
}

/**
 * Build the existing `set-metadata` command that applies an annotation
 * merge to one node of `document`. Validates node existence, the merged
 * record (depth/size/unsafe keys) and the 256 KiB project budget with the
 * replacement applied. The command is inert data — applying it (pinned to
 * a revision, one undo) stays with the caller's edit batch.
 */
export function buildCinematicBindingSetMetadataCommand(
  document: ProjectDocument,
  nodeId: string,
  annotation: CinematicBindingAnnotationInput | null,
): { type: 'set-metadata'; nodeId: string; extras: JsonRecord | null } {
  if (!isStableId(nodeId)) {
    throw new CinematicBindingsError('invalid-arguments', 'nodeId must be a stable id')
  }
  const part = document.parts.find((candidate) => candidate.id === nodeId)
  const group = part === undefined ? document.groups.find((candidate) => candidate.id === nodeId) : undefined
  const node: PartRecord | GroupRecord | undefined = part ?? group
  if (node === undefined) {
    throw new CinematicBindingsError('unknown-node', `unknown node "${nodeId}"`, {
      matchedNodeIds: [nodeId],
    })
  }
  const merged = mergeCinematicBindingIntoExtras(node.extras ?? null, annotation)
  const withExtras = <T extends PartRecord | GroupRecord>(record: T): T => {
    const next = { ...record }
    if (merged === null) {
      delete next.extras
    } else {
      next.extras = cloneJsonRecord(merged)
    }
    return next
  }
  const synthetic = {
    assetExtras: document.assetExtras,
    groups: document.groups.map((candidate) => (candidate.id === nodeId ? withExtras(candidate) : candidate)),
    parts: document.parts.map((candidate) => (candidate.id === nodeId ? withExtras(candidate) : candidate)),
  }
  const projectIssues = toBindingIssues(validateProjectExtras(synthetic))
  // validateProjectExtras re-checks every record; surface only failures on
  // the merged node's record plus the project-budget issue itself (path
  // 'extras'), which fails closed whenever the synthetic total is over the
  // 256 KiB cap — pre-existing damage on unrelated nodes is not this
  // merge's to report, but an over-budget project blocks new annotation
  // writes until it is cleaned up through the ordinary metadata commands.
  const introduced = projectIssues.filter(
    (issue) =>
      issue.path === 'extras' ||
      issue.path.startsWith(`parts[${document.parts.findIndex((p) => p.id === nodeId)}].extras`) ||
      issue.path.startsWith(`groups[${document.groups.findIndex((g) => g.id === nodeId)}].extras`),
  )
  if (introduced.length > 0) {
    throw new CinematicBindingsError('extras-invalid', 'merged extras exceed the project extras budget', {
      issues: introduced,
    })
  }
  return { type: 'set-metadata', nodeId, extras: merged }
}

// ---------------------------------------------------------------------------
// Clone remapping
// ---------------------------------------------------------------------------

function validateIdMap(idMap: Readonly<Record<string, string>>): void {
  for (const [from, to] of Object.entries(idMap)) {
    if (!isStableId(from) || !isStableId(to)) {
      throw new CinematicBindingsError(
        'invalid-arguments',
        'clone id map keys and values must be stable ids',
      )
    }
  }
}

/**
 * Remap owner/target references of one annotation through a clone id map
 * (old node id -> cloned node id). References absent from the map are kept
 * verbatim. Throws when the remap would duplicate a target.
 */
export function remapCinematicBindingAnnotation(
  annotation: CinematicBindingAnnotation,
  idMap: Readonly<Record<string, string>>,
): CinematicBindingAnnotation {
  validateIdMap(idMap)
  const remapped: CinematicBindingAnnotation = {
    version: CINEMATIC_BINDING_VERSION,
    role: annotation.role,
    ...(annotation.ownerId !== undefined
      ? { ownerId: idMap[annotation.ownerId] ?? annotation.ownerId }
      : {}),
    ...(annotation.targetIds !== undefined
      ? { targetIds: annotation.targetIds.map((id) => idMap[id] ?? id) }
      : {}),
    ...(annotation.cueId !== undefined ? { cueId: annotation.cueId } : {}),
    ...(annotation.initialState !== undefined ? { initialState: annotation.initialState } : {}),
    // Provenance is carried verbatim: a clone keeps the fixture/semantic
    // identity of its source annotation (semanticId is not a node ref).
    ...(annotation.fixture !== undefined ? { fixture: annotation.fixture } : {}),
    ...(annotation.semanticId !== undefined ? { semanticId: annotation.semanticId } : {}),
  }
  const issues = validateCinematicBinding(remapped)
  if (issues.length > 0) {
    throw new CinematicBindingsError('invalid-annotation', 'remapped modlerCinematic annotation is invalid', {
      issues,
    })
  }
  return remapped
}

/**
 * Remap the annotation inside a full extras record (clone path), preserving
 * all other keys. Records without an annotation are returned cloned and
 * unchanged; an invalid annotation throws instead of being silently kept.
 */
export function remapCinematicBindingExtras(
  extras: JsonRecord,
  idMap: Readonly<Record<string, string>>,
): JsonRecord {
  const cloned = cloneJsonRecord(extras)
  if (!(CINEMATIC_BINDING_KEY in cloned)) {
    return cloned
  }
  const { annotation, issues } = readCinematicBindingAnnotation(cloned[CINEMATIC_BINDING_KEY])
  if (annotation === null) {
    throw new CinematicBindingsError('invalid-annotation', 'modlerCinematic annotation is invalid', { issues })
  }
  const remapped = remapCinematicBindingAnnotation(annotation, idMap)
  cloned[CINEMATIC_BINDING_KEY] = cloneCinematicBindingAnnotation(remapped) as unknown as JsonRecord[string]
  const mergedIssues = validateMergedExtrasRecord(cloned)
  if (mergedIssues.length > 0) {
    throw new CinematicBindingsError('extras-invalid', 'remapped extras record is invalid', {
      issues: mergedIssues,
    })
  }
  return cloned
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

interface NodeEntry {
  id: string
  name: string
  nodeKind: 'part' | 'group'
  extras?: JsonRecord
  part?: PartRecord
}

/** Parts in document order, then groups (mirrors the host `findNode`). */
function nodeEntries(document: ProjectDocument): NodeEntry[] {
  return [
    ...document.parts.map((part) => ({
      id: part.id,
      name: part.name,
      nodeKind: 'part' as const,
      extras: part.extras,
      part,
    })),
    ...document.groups.map((group) => ({
      id: group.id,
      name: group.name,
      nodeKind: 'group' as const,
      extras: group.extras,
    })),
  ]
}

function descendantPartIds(document: ProjectDocument, groupId: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const walk = (id: string): void => {
    if (seen.has(id)) return
    seen.add(id)
    for (const part of document.parts) {
      if (part.parentGroupId === id) out.push(part.id)
    }
    for (const group of document.groups) {
      if (group.parentGroupId === id) walk(group.id)
    }
  }
  walk(groupId)
  return out
}

function rawString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function rawStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
}

function distinctInOrder(values: Iterable<string>): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value)
      out.push(value)
    }
  }
  return out
}

function resolveCue(
  document: ProjectDocument,
  cueId: string,
  sequenceId: string | undefined,
): CinematicBindingCueResolution {
  const unresolved: CinematicBindingCueResolution = {
    cueId,
    resolved: false,
    kind: null,
    clipId: null,
    markerId: null,
    frame: null,
    ambiguous: false,
  }
  if (sequenceId !== undefined) {
    const clip = document.clips.find((candidate) => candidate.id === sequenceId)!
    if (cueId === clip.id) {
      return { cueId, resolved: true, kind: 'clip', clipId: clip.id, markerId: null, frame: null, ambiguous: false }
    }
    const byId = (clip.markers ?? []).filter((marker) => marker.id === cueId)
    if (byId.length === 1) {
      return {
        cueId, resolved: true, kind: 'marker-id', clipId: clip.id,
        markerId: byId[0].id, frame: byId[0].frame, ambiguous: false,
      }
    }
    if (byId.length > 1) {
      return { ...unresolved, clipId: clip.id, ambiguous: true }
    }
    const byName = (clip.markers ?? []).filter((marker) => marker.name === cueId)
    if (byName.length === 1) {
      return {
        cueId, resolved: true, kind: 'marker-name', clipId: clip.id,
        markerId: byName[0].id, frame: byName[0].frame, ambiguous: false,
      }
    }
    if (byName.length > 1) {
      return { ...unresolved, clipId: clip.id, ambiguous: true }
    }
    return { ...unresolved, clipId: clip.id }
  }
  const clip = document.clips.find((candidate) => candidate.id === cueId)
  const markerHits = document.clips.flatMap((candidate) =>
    (candidate.markers ?? [])
      .filter((marker) => marker.id === cueId)
      .map((marker) => ({ clipId: candidate.id, marker })),
  )
  const total = (clip !== undefined ? 1 : 0) + markerHits.length
  if (total === 1) {
    return clip !== undefined
      ? { cueId, resolved: true, kind: 'clip', clipId: clip.id, markerId: null, frame: null, ambiguous: false }
      : {
          cueId, resolved: true, kind: 'marker-id', clipId: markerHits[0].clipId,
          markerId: markerHits[0].marker.id, frame: markerHits[0].marker.frame, ambiguous: false,
        }
  }
  if (total > 1) {
    return { ...unresolved, ambiguous: true }
  }
  const nameHits = document.clips.flatMap((candidate) =>
    (candidate.markers ?? [])
      .filter((marker) => marker.name === cueId)
      .map((marker) => ({ clipId: candidate.id, marker })),
  )
  if (nameHits.length === 1) {
    return {
      cueId, resolved: true, kind: 'marker-name', clipId: nameHits[0].clipId,
      markerId: nameHits[0].marker.id, frame: nameHits[0].marker.frame, ambiguous: false,
    }
  }
  return nameHits.length > 1 ? { ...unresolved, ambiguous: true } : unresolved
}

/** Directed owner/target edges per subject (existing nodes only). */
function buildLinkGraph(
  claimedByNode: ReadonlyMap<string, { ownerId: string | null; targetIds: string[] }>,
  nodeIds: ReadonlySet<string>,
): Map<string, string[]> {
  const graph = new Map<string, string[]>()
  for (const [nodeId, claimed] of claimedByNode) {
    const edges: string[] = []
    if (claimed.ownerId !== null && nodeIds.has(claimed.ownerId)) edges.push(claimed.ownerId)
    for (const targetId of claimed.targetIds) {
      if (nodeIds.has(targetId)) edges.push(targetId)
    }
    graph.set(nodeId, distinctInOrder(edges))
  }
  return graph
}

/** Nodes reachable... cycle membership: nodes that can reach themselves. */
function cycleNodeIdsFor(
  graph: ReadonlyMap<string, readonly string[]>,
  start: string,
): string[] {
  // DFS from start's successors looking for a path back to start; the
  // visited set makes owner/target cycles terminate instead of looping.
  const onCycle = new Set<string>()
  const stack: string[] = [...(graph.get(start) ?? [])]
  const visited = new Set<string>()
  while (stack.length > 0) {
    const current = stack.pop()!
    if (current === start) {
      onCycle.add(start)
      continue
    }
    if (visited.has(current)) continue
    visited.add(current)
    // Only nodes that can still lead back matter; record the whole found
    // path members conservatively via a second pass below.
    for (const next of graph.get(current) ?? []) stack.push(next)
  }
  if (!onCycle.has(start)) {
    return []
  }
  // Collect every node that lies on some start->...->start path: nodes
  // reachable from start that can also reach start.
  const reachableFromStart = new Set<string>([start])
  const forward: string[] = [start]
  const seenForward = new Set<string>([start])
  while (forward.length > 0) {
    const current = forward.pop()!
    for (const next of graph.get(current) ?? []) {
      reachableFromStart.add(next)
      if (!seenForward.has(next)) {
        seenForward.add(next)
        forward.push(next)
      }
    }
  }
  const canReachStart = new Set<string>([start])
  const reverse = new Map<string, string[]>()
  for (const [from, tos] of graph) {
    for (const to of tos) {
      const list = reverse.get(to) ?? []
      list.push(from)
      reverse.set(to, list)
    }
  }
  const backward: string[] = [start]
  const seenBackward = new Set<string>([start])
  while (backward.length > 0) {
    const current = backward.pop()!
    for (const prev of reverse.get(current) ?? []) {
      canReachStart.add(prev)
      if (!seenBackward.has(prev)) {
        seenBackward.add(prev)
        backward.push(prev)
      }
    }
  }
  return [...reachableFromStart].filter((id) => canReachStart.has(id)).sort()
}

function identityKey(row: {
  role: string | null
  ownerId: string | null
  cueId: string | null
}): string {
  return JSON.stringify([row.role, row.ownerId, row.cueId])
}

/** Stable identity key grouping duplicate bindings for ambiguity reports. */
export function cinematicBindingIdentityKey(annotation: CinematicBindingAnnotation): string {
  return identityKey({
    role: annotation.role,
    ownerId: annotation.ownerId ?? null,
    cueId: annotation.cueId ?? null,
  })
}

function checkLive(options: CinematicBindingQueryOptions): void {
  if (options.signal?.aborted) {
    throw new CinematicBindingsError('cancelled', 'cinematic binding discovery cancelled')
  }
  if (options.isCurrent !== undefined && !options.isCurrent()) {
    throw new CinematicBindingsError('stale-revision', 'cinematic binding discovery is stale (generation moved on)')
  }
}

function assertFilterText(
  value: string | undefined,
  field: string,
  stable: boolean,
): void {
  if (value === undefined) return
  const ok = stable ? isStableId(value) : isBoundedText(value)
  if (!ok) {
    throw new CinematicBindingsError('invalid-arguments', `${field} must be ${stable ? 'a stable id' : 'nonblank bounded text'}`)
  }
}

function explicitNodeIdList(options: CinematicBindingQueryOptions): string[] | null {
  const lists: string[][] = []
  if (options.nodeId !== undefined) lists.push([options.nodeId])
  if (options.nodeIds !== undefined) lists.push([...options.nodeIds])
  if (lists.length === 0) return null
  const flat = lists.flat()
  for (const id of flat) {
    if (!isStableId(id)) {
      throw new CinematicBindingsError('invalid-arguments', 'explicit node ids must be stable ids')
    }
  }
  if (flat.length === 0 || flat.length > 256) {
    throw new CinematicBindingsError('invalid-arguments', 'explicit node ids must contain 1..256 ids')
  }
  if (new Set(flat).size !== flat.length) {
    throw new CinematicBindingsError('invalid-arguments', 'explicit node ids must be distinct')
  }
  return flat
}

/**
 * Paged, revision-bound cinematic binding discovery. Pure and bounded:
 * signallable cancellation, stale expected revisions and stale cursors
 * fail closed; rows appear in parts-then-groups document order; at most
 * {@link CINEMATIC_BINDING_MAX_PAGE_ROWS} rows per page.
 */
export function discoverCinematicBindings(
  document: ProjectDocument,
  revision: number,
  options: CinematicBindingQueryOptions = {},
): CinematicBindingDiscovery {
  const fail = (code: CinematicBindingErrorCode, message: string): never => {
    throw new CinematicBindingsError(code, message)
  }
  checkLive(options)
  if (!Number.isSafeInteger(revision) || revision < 0) {
    fail('invalid-arguments', 'revision must be a nonnegative safe integer')
  }
  if (options.expectedRevision !== undefined && options.expectedRevision !== revision) {
    fail('stale-revision', `stale revision: expected ${options.expectedRevision}, current ${revision}`)
  }
  if (options.cursor !== undefined) {
    if (!Number.isSafeInteger(options.cursor.revision) || !Number.isSafeInteger(options.cursor.offset) || options.cursor.offset < 0) {
      fail('invalid-arguments', 'cursor must carry a safe-integer revision and nonnegative offset')
    }
    if (options.cursor.revision !== revision) {
      fail('stale-revision', 'inspection cursor belongs to another revision')
    }
  }
  assertFilterText(options.role, 'role', false)
  assertFilterText(options.ownerId, 'ownerId', true)
  assertFilterText(options.targetId, 'targetId', true)
  assertFilterText(options.cueId, 'cueId', true)
  assertFilterText(options.semanticId, 'semanticId', false)
  if (options.sequenceId !== undefined) {
    assertFilterText(options.sequenceId, 'sequenceId', true)
    if (!document.clips.some((clip) => clip.id === options.sequenceId)) {
      fail('unknown-clip', `unknown sequence clip "${options.sequenceId}"`)
    }
  }
  const explicitIds = explicitNodeIdList(options)
  const entries = nodeEntries(document)
  const entryById = new Map(entries.map((entry) => [entry.id, entry]))
  if (explicitIds !== null) {
    for (const id of explicitIds) {
      if (!entryById.has(id)) {
        fail('unknown-node', `unknown node "${id}"`)
      }
    }
  }
  const explicitSet = explicitIds !== null ? new Set(explicitIds) : null

  // Material helpers (resolvable ids only; dangling assignments ignored).
  const resolvableMaterialIds = new Set(documentMaterials(document).map((material) => material.id))
  const partMaterialIds = new Map<string, string[]>()
  for (const part of document.parts) {
    const ids = distinctInOrder(
      part.mesh.faces.flatMap((face) =>
        face.materialId != null && resolvableMaterialIds.has(face.materialId) ? [face.materialId] : [],
      ),
    ).sort()
    partMaterialIds.set(part.id, ids)
  }
  const groupPartCache = new Map<string, string[]>()
  const partsUnder = (entry: NodeEntry): string[] => {
    if (entry.nodeKind === 'part') return [entry.id]
    let cached = groupPartCache.get(entry.id)
    if (cached === undefined) {
      cached = descendantPartIds(document, entry.id)
      groupPartCache.set(entry.id, cached)
    }
    return cached
  }
  const materialIdsForNode = (nodeIdValue: string): string[] => {
    const entry = entryById.get(nodeIdValue)
    if (entry === undefined) return []
    return distinctInOrder(partsUnder(entry).flatMap((partId) => partMaterialIds.get(partId) ?? [])).sort()
  }
  const consumerPartsFor = (materialIds: readonly string[]): string[] => {
    if (materialIds.length === 0) return []
    const wanted = new Set(materialIds)
    return document.parts
      .filter((part) => part.mesh.faces.some((face) => face.materialId != null && wanted.has(face.materialId)))
      .map((part) => part.id)
  }

  // Candidate claimed links + validity, one pass in document order.
  interface Candidate {
    entry: NodeEntry
    hasAnnotationKey: boolean
    annotation: CinematicBindingAnnotation | null
    valid: boolean
    issues: CinematicBindingIssue[]
    role: string | null
    ownerId: string | null
    targetIds: string[]
    cueId: string | null
    initialState: string | null
    fixture: string | null
    semanticId: string | null
  }
  const candidates: Candidate[] = []
  let annotatedNodeCount = 0
  let invalidAnnotationCount = 0
  for (const entry of entries) {
    const extras = entry.extras as Record<string, unknown> | undefined
    const hasKey = extras !== undefined && CINEMATIC_BINDING_KEY in extras
    const raw = hasKey && extras !== undefined ? extras[CINEMATIC_BINDING_KEY] : undefined
    const parsed = hasKey
      ? readCinematicBindingAnnotation(raw)
      : { annotation: null, issues: [] }
    const valid = !hasKey || parsed.annotation !== null
    if (hasKey) {
      annotatedNodeCount += 1
      if (!valid) invalidAnnotationCount += 1
    }
    const rawRecord = isPlainRecord(raw) ? raw : null
    candidates.push({
      entry,
      hasAnnotationKey: hasKey,
      annotation: parsed.annotation,
      valid,
      issues: parsed.issues,
      role: rawRecord !== null ? rawString(rawRecord.role) : null,
      ownerId: rawRecord !== null ? rawString(rawRecord.ownerId) : null,
      targetIds: rawRecord !== null ? rawStringList(rawRecord.targetIds) : [],
      cueId: rawRecord !== null ? rawString(rawRecord.cueId) : null,
      initialState: rawRecord !== null ? rawString(rawRecord.initialState) : null,
      fixture: rawRecord !== null ? rawString(rawRecord.fixture) : null,
      semanticId: rawRecord !== null ? rawString(rawRecord.semanticId) : null,
    })
  }

  const matchesFilter = (candidate: Candidate): { matched: boolean; reasons: string[] } => {
    const reasons: string[] = []
    if (explicitSet !== null) {
      if (!explicitSet.has(candidate.entry.id)) return { matched: false, reasons }
      reasons.push('explicit-node-id')
    } else if (!candidate.hasAnnotationKey) {
      // Unannotated nodes are visible only through an explicit id selection.
      return { matched: false, reasons }
    }
    if (options.role !== undefined) {
      if (candidate.role !== options.role) return { matched: false, reasons }
      reasons.push('role-match')
    }
    if (options.ownerId !== undefined) {
      if (candidate.ownerId !== options.ownerId) return { matched: false, reasons }
      reasons.push('owner-match')
    }
    if (options.targetId !== undefined) {
      if (!candidate.targetIds.includes(options.targetId)) return { matched: false, reasons }
      reasons.push('target-match')
    }
    if (options.cueId !== undefined) {
      if (candidate.cueId !== options.cueId) return { matched: false, reasons }
      reasons.push('cue-match')
    }
    if (options.semanticId !== undefined) {
      if (candidate.semanticId !== options.semanticId) return { matched: false, reasons }
      reasons.push('semantic-id-match')
    }
    if (reasons.length === 0) reasons.push('annotated')
    return { matched: true, reasons }
  }

  const matched: Array<{ candidate: Candidate; reasons: string[] }> = []
  for (const candidate of candidates) {
    const { matched: ok, reasons } = matchesFilter(candidate)
    if (ok) matched.push({ candidate, reasons })
  }

  checkLive(options)
  const offset = options.cursor?.offset ?? 0
  if (options.cursor !== undefined && matched.length > 0 && offset >= matched.length) {
    fail('invalid-arguments', 'cursor offset is outside the current result set')
  }
  if (options.cursor !== undefined && matched.length === 0 && offset > 0) {
    fail('invalid-arguments', 'cursor offset is outside the current result set')
  }

  // Ambiguity groups among matches (duplicate role+owner+cue identity).
  const identityGroups = new Map<string, CinematicBindingAmbiguityGroup & { key: string }>()
  for (const { candidate } of matched) {
    if (!candidate.hasAnnotationKey) continue
    const key = identityKey(candidate)
    const group = identityGroups.get(key) ?? {
      key,
      role: candidate.role,
      ownerId: candidate.ownerId,
      cueId: candidate.cueId,
      nodeIds: [],
    }
    group.nodeIds.push(candidate.entry.id)
    identityGroups.set(key, group)
  }
  const ambiguities: CinematicBindingAmbiguityGroup[] = [...identityGroups.values()]
    .filter((group) => group.nodeIds.length > 1)
    .map((group) => ({
      role: group.role,
      ownerId: group.ownerId,
      cueId: group.cueId,
      nodeIds: group.nodeIds,
    }))
  const ambiguousWith = new Map<string, string[]>()
  for (const group of identityGroups.values()) {
    if (group.nodeIds.length <= 1) continue
    for (const nodeIdValue of group.nodeIds) {
      ambiguousWith.set(nodeIdValue, group.nodeIds.filter((id) => id !== nodeIdValue))
    }
  }

  const graph = buildLinkGraph(
    new Map(candidates.map((candidate) => [candidate.entry.id, candidate])),
    new Set(entries.map((entry) => entry.id)),
  )

  const clipsToCheck = options.sequenceId !== undefined
    ? document.clips.filter((clip) => clip.id === options.sequenceId)
    : document.clips

  const page = matched.slice(offset, offset + CINEMATIC_BINDING_MAX_PAGE_ROWS)
  checkLive(options)
  const items: CinematicBindingRow[] = page.map(({ candidate, reasons }) => {
    const { entry } = candidate
    const resolvedTargetIds = distinctInOrder(candidate.targetIds.filter((id) => entryById.has(id)))
    const unresolvedTargetIds = distinctInOrder(candidate.targetIds.filter((id) => !entryById.has(id)))
    const seenTargets = new Set<string>()
    const duplicateTargetIds: string[] = []
    for (const targetId of candidate.targetIds) {
      if (seenTargets.has(targetId) && !duplicateTargetIds.includes(targetId)) {
        duplicateTargetIds.push(targetId)
      }
      seenTargets.add(targetId)
    }
    const ownerEntry = candidate.ownerId !== null ? entryById.get(candidate.ownerId) : undefined
    const unresolvedReferences: CinematicBindingUnresolvedReference[] = []
    if (candidate.ownerId !== null && ownerEntry === undefined) {
      unresolvedReferences.push({ nodeId: entry.id, field: 'ownerId', referencedId: candidate.ownerId })
    }
    for (const targetId of unresolvedTargetIds) {
      unresolvedReferences.push({ nodeId: entry.id, field: 'targetIds', referencedId: targetId })
    }
    const cue = candidate.cueId !== null ? resolveCue(document, candidate.cueId, options.sequenceId) : null
    if (cue !== null && !cue.resolved) {
      unresolvedReferences.push({ nodeId: entry.id, field: 'cueId', referencedId: candidate.cueId! })
    }
    const subjectMaterials = materialIdsForNode(entry.id)
    const targetMaterials = resolvedTargetIds.flatMap((targetId) => materialIdsForNode(targetId))
    const materialIds = distinctInOrder([...subjectMaterials, ...targetMaterials]).sort()
    const animatedInSequence = clipsToCheck.some((clip) =>
      clip.tracks.some((track) => track.nodeId === entry.id && track.keys.length > 0),
    )
    const disagreements: string[] = []
    const initial = candidate.initialState?.trim().toLowerCase()
    if (animatedInSequence && (initial === 'off' || initial === 'dormant' || initial === 'inactive')) {
      disagreements.push('initial-state-off-but-animated')
    }
    return {
      nodeId: entry.id,
      nodeKind: entry.nodeKind,
      name: entry.name,
      annotation: candidate.annotation !== null ? cloneCinematicBindingAnnotation(candidate.annotation) : null,
      valid: candidate.valid,
      issues: candidate.issues,
      reasons,
      role: candidate.role,
      ownerId: candidate.ownerId,
      targetIds: [...candidate.targetIds],
      cueId: candidate.cueId,
      initialState: candidate.initialState,
      fixture: candidate.fixture,
      semanticId: candidate.semanticId,
      owner: ownerEntry !== undefined
        ? { nodeId: ownerEntry.id, nodeKind: ownerEntry.nodeKind, name: ownerEntry.name }
        : null,
      resolvedTargetIds,
      unresolvedTargetIds,
      duplicateTargetIds,
      unresolvedReferences,
      cue,
      ambiguousWithNodeIds: ambiguousWith.get(entry.id) ?? [],
      cycleNodeIds: cycleNodeIdsFor(graph, entry.id),
      materialIds,
      materialConsumerPartIds: consumerPartsFor(materialIds),
      affectedNodeIds: distinctInOrder([
        entry.id,
        ...(ownerEntry !== undefined ? [ownerEntry.id] : []),
        ...resolvedTargetIds,
      ]),
      animatedInSequence,
      disagreements,
    }
  })

  // Top-level unresolved aggregate over all matches (not just the page),
  // capped so a pathological document cannot flood the reply.
  const allUnresolved: CinematicBindingUnresolvedReference[] = []
  let unresolvedTruncated = false
  for (const { candidate } of matched) {
    const refs: CinematicBindingUnresolvedReference[] = []
    if (candidate.ownerId !== null && !entryById.has(candidate.ownerId)) {
      refs.push({ nodeId: candidate.entry.id, field: 'ownerId', referencedId: candidate.ownerId })
    }
    for (const targetId of distinctInOrder(candidate.targetIds.filter((id) => !entryById.has(id)))) {
      refs.push({ nodeId: candidate.entry.id, field: 'targetIds', referencedId: targetId })
    }
    if (candidate.cueId !== null) {
      const cue = resolveCue(document, candidate.cueId, options.sequenceId)
      if (!cue.resolved) {
        refs.push({ nodeId: candidate.entry.id, field: 'cueId', referencedId: candidate.cueId })
      }
    }
    for (const ref of refs) {
      if (allUnresolved.length < CINEMATIC_BINDING_MAX_UNRESOLVED_REFERENCES) {
        allUnresolved.push(ref)
      } else {
        unresolvedTruncated = true
      }
    }
  }

  checkLive(options)
  const nextOffset = offset + page.length
  return {
    kind: 'cinematic-bindings',
    revision,
    matchCount: matched.length,
    totals: {
      partCount: document.parts.length,
      groupCount: document.groups.length,
      clipCount: document.clips.length,
      annotatedNodeCount,
      invalidAnnotationCount,
    },
    items,
    unresolvedReferences: allUnresolved,
    unresolvedReferencesTruncated: unresolvedTruncated,
    ambiguities,
    nextCursor: nextOffset < matched.length ? { revision, offset: nextOffset } : null,
  }
}

// ---------------------------------------------------------------------------
// Explicit stable target-set resolution
// ---------------------------------------------------------------------------

/**
 * Resolve an explicit, stable write set from a binding query. Fails closed:
 * zero matches, ambiguous multiple matches without an explicit `nodeIds`
 * selection, a selection outside the matches, an invalid selected
 * annotation, or (with `requireResolved`) any unresolved reference all
 * throw {@link CinematicBindingsError} instead of returning a partial set.
 * Explicit ids with no annotation (old scenes) resolve to themselves.
 */
export function resolveCinematicBindingTargetSet(
  document: ProjectDocument,
  revision: number,
  options: ResolveCinematicBindingTargetSetOptions = {},
): CinematicBindingTargetSet {
  const discoveryOptions: CinematicBindingQueryOptions = {
    ...(options.role !== undefined ? { role: options.role } : {}),
    ...(options.ownerId !== undefined ? { ownerId: options.ownerId } : {}),
    ...(options.targetId !== undefined ? { targetId: options.targetId } : {}),
    ...(options.cueId !== undefined ? { cueId: options.cueId } : {}),
    ...(options.semanticId !== undefined ? { semanticId: options.semanticId } : {}),
    ...(options.sequenceId !== undefined ? { sequenceId: options.sequenceId } : {}),
    ...(options.expectedRevision !== undefined ? { expectedRevision: options.expectedRevision } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.isCurrent !== undefined ? { isCurrent: options.isCurrent } : {}),
  }
  const hasCriteria =
    options.role !== undefined ||
    options.ownerId !== undefined ||
    options.targetId !== undefined ||
    options.cueId !== undefined ||
    options.semanticId !== undefined
  // Collect every criteria match (no paging cursor) by walking pages
  // internally. Explicit subjects do not narrow this pass, so duplicate
  // identities among unselected matches stay visible as ambiguity.
  const collectAll = (extra: CinematicBindingQueryOptions): CinematicBindingRow[] => {
    const all: CinematicBindingRow[] = []
    let cursor: { revision: number; offset: number } | undefined
    for (;;) {
      const page = discoverCinematicBindings(document, revision, {
        ...discoveryOptions,
        ...extra,
        ...(cursor !== undefined ? { cursor } : {}),
      })
      all.push(...page.items)
      if (page.nextCursor === null) break
      cursor = page.nextCursor
    }
    return all
  }
  const allItems = collectAll({})

  let selected: CinematicBindingRow[]
  let explicitNodeIds: string[] | null = null
  if (options.nodeIds !== undefined) {
    explicitNodeIds = [...options.nodeIds]
    // Reuse discovery's explicit-id grammar (stable, distinct, 1..256).
    explicitNodeIdList({ nodeIds: explicitNodeIds })
    const wanted = new Set(explicitNodeIds)
    selected = allItems.filter((row) => wanted.has(row.nodeId))
    const selectedIds = new Set(selected.map((row) => row.nodeId))
    for (const id of explicitNodeIds) {
      if (selectedIds.has(id)) continue
      const exists =
        document.parts.some((part) => part.id === id) || document.groups.some((group) => group.id === id)
      if (!exists) {
        throw new CinematicBindingsError('unknown-node', `unknown node "${id}"`, {
          matchedNodeIds: allItems.map((row) => row.nodeId),
        })
      }
      if (hasCriteria) {
        throw new CinematicBindingsError(
          'selection-not-matched',
          `explicit subject "${id}" is not among the matched bindings`,
          { matchedNodeIds: allItems.map((row) => row.nodeId) },
        )
      }
      // Old scene: an existing but unannotated node named explicitly.
      const explicitRows = collectAll({ nodeIds: [id] })
      selected.push(...explicitRows)
    }
    // Document order (parts, then groups) regardless of selection order.
    const order = new Map<string, number>()
    nodeEntries(document).forEach((entry, index) => order.set(entry.id, index))
    selected.sort((a, b) => (order.get(a.nodeId) ?? 0) - (order.get(b.nodeId) ?? 0))
  } else if (allItems.length === 0) {
    throw new CinematicBindingsError('no-matches', 'no cinematic binding matches the requested filters', {
      matchedNodeIds: [],
    })
  } else if (allItems.length > 1) {
    throw new CinematicBindingsError(
      'ambiguous',
      'multiple cinematic bindings match; select subjects explicitly with nodeIds',
      { matchedNodeIds: allItems.map((row) => row.nodeId) },
    )
  } else {
    selected = allItems
  }

  for (const row of selected) {
    if (!row.valid) {
      throw new CinematicBindingsError(
        'invalid-annotation',
        `selected node "${row.nodeId}" carries an invalid modlerCinematic annotation`,
        { issues: row.issues, matchedNodeIds: selected.map((candidate) => candidate.nodeId) },
      )
    }
  }

  const unresolvedReferences = selected.flatMap((row) => row.unresolvedReferences)
  if (options.requireResolved === true && unresolvedReferences.length > 0) {
    throw new CinematicBindingsError(
      'unresolved-reference',
      'selected cinematic bindings contain unresolved references',
      { unresolvedReferences, matchedNodeIds: selected.map((row) => row.nodeId) },
    )
  }

  const ambiguousNodeIds = distinctInOrder(
    selected.flatMap((row) =>
      row.ambiguousWithNodeIds.filter((id) => !selected.some((candidate) => candidate.nodeId === id)),
    ),
  )
  const cycleSets = new Map<string, string[]>()
  for (const row of selected) {
    if (row.cycleNodeIds.length > 0) {
      cycleSets.set(row.cycleNodeIds.join('\n'), row.cycleNodeIds)
    }
  }

  return {
    revision,
    subjectNodeIds: selected.map((row) => row.nodeId),
    explicitNodeIds,
    targetNodeIds: distinctInOrder(selected.flatMap((row) => row.resolvedTargetIds)),
    ownerNodeIds: distinctInOrder(
      selected.flatMap((row) => (row.owner !== null ? [row.owner.nodeId] : [])),
    ),
    cueIds: distinctInOrder(
      selected.flatMap((row) => (row.cueId !== null ? [row.cueId] : [])),
    ),
    unresolvedReferences,
    ambiguousNodeIds,
    cycles: [...cycleSets.values()].map((nodeIds) => ({ nodeIds })),
    materialIds: distinctInOrder(selected.flatMap((row) => row.materialIds)).sort(),
    materialConsumerPartIds: distinctInOrder(selected.flatMap((row) => row.materialConsumerPartIds)),
    affectedNodeIds: distinctInOrder(selected.flatMap((row) => row.affectedNodeIds)),
  }
}

/** Byte length helper re-exported for budget diagnostics in callers/tests. */
export function cinematicBindingExtrasByteLength(value: unknown): number | null {
  return extrasByteLength(value)
}
