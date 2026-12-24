/**
 * A3 bounded game-asset authoring surface (lowpoly-modler-g833.20).
 *
 * One semantic, paged discovery/diagnostics operation over the same
 * planners the editor UI drives (`partSkin`, `weightAuthoring`,
 * `weightTransfer`, `proceduralChainBinding`, `componentReplacement`,
 * `weightedModule`, `animatedClearanceReview`, `gameDeliveryCheck`):
 * a smaller agent discovers which authoring operations the committed
 * document + caller profile support, pages per-part skin summaries
 * (counts and joint names only — never per-vertex rows), and samples
 * clip track counts, without downloading every vertex. Mutations stay
 * on the existing single-commit paths (edit batches pinned to a
 * revision, or the planners' `DocumentEdit`s applied once through
 * `EditorSession.apply`); this module never edits and never accepts
 * filesystem paths — native import/picker stays with the existing
 * picker-only host tools.
 *
 * Discovery (A3): call `inspect_scene` with query
 * `{kind: "skin-authoring", profile: "full"|"limited"|"legacy"}` — see
 * `docs/live-editor-api.md` ("Game-asset authoring discovery").
 */

import type { ProjectDocument } from '../editor/document'
import {
  skinFamilyRefForRig,
  skinRecordFor,
  skinnedPartIds,
  validatePartSkinRecords,
} from '../editor/partSkin'

/** Host page cap shared with every other paged inspection (64 rows). */
export const GAME_ASSET_AUTHORING_MAX_PAGE_ROWS = 64
/** Per-part diagnostic rows in one summary (document order, capped). */
export const GAME_ASSET_AUTHORING_MAX_DIAGNOSTICS_PER_PART = 16

/** Caller capability profile: full editor host, limited agent host, or an
 * old host/document generation without the skin authoring surface. */
export type GameAssetAuthoringProfile = 'full' | 'limited' | 'legacy'

export type GameAssetOperationId =
  | 'rig-create'
  | 'rig-adopt'
  | 'scoped-weights'
  | 'envelope-bind'
  | 'chain-bind'
  | 'weight-transfer'
  | 'rigid-swap'
  | 'weighted-swap'
  | 'module-exchange'
  | 'clip-sample'
  | 'coverage'
  | 'delivery-check'

/** Existing committed surface each operation rides on (no new mutation verbs). */
export type GameAssetOperationSurface =
  | 'edit-batch:capture-shared-rig'
  | 'edit-batch:bind-skin'
  | 'edit-batch:set-skin-weights'
  | 'edit-batch:bind-procedural-chain'
  | 'edit-batch:transfer-weights'
  | 'edit-batch:replace-component'
  | 'edit-batch:exchange-weighted-module'
  | 'edit-batch:exchange-weighted-module'
  | 'inspection:skin-authoring'
  | 'inspection:motion-analysis'
  | 'inspection:asset-check'

export interface GameAssetOperation {
  id: GameAssetOperationId
  /** Existing UI/DSL surface that performs this operation in one commit. */
  via: GameAssetOperationSurface
  /** False when the document/profile/host generation cannot support it. */
  available: boolean
  /** Smallest corrective action when unavailable; null when available. */
  unavailableReason: string | null
}

export interface SkinAuthoringPartSummary {
  partId: string
  skinned: boolean
  family: { namespace: string; profile: string; revision: number } | null
  /** Weighted vertex-row count only; rows themselves are never returned. */
  rowCount: number
  /** Distinct influence binding names, sorted; no per-vertex data. */
  joints: string[]
  vertexCount: number
  faceCount: number
  /** True when a document recipe regenerates this part (chain provenance). */
  procedural: boolean
  diagnostics: Array<{ code: string; message: string }>
}

export interface SkinAuthoringClipSample {
  clipId: string
  frame: number | null
  endFrame: number
  trackCount: number
  keyCount: number
  /** Track node ids in document order, capped at the page cap. */
  nodeIds: string[]
  truncated: boolean
}

export interface SkinAuthoringSummary {
  profile: GameAssetAuthoringProfile
  totals: {
    partCount: number
    skinnedPartCount: number
    hasSharedRig: boolean
    clipCount: number
  }
  operations: GameAssetOperation[]
  items: SkinAuthoringPartSummary[]
  clipSample: SkinAuthoringClipSample | null
  nextCursor: { revision: number; offset: number } | null
}

export type GameAssetAuthoringErrorCode =
  | 'unknown-part'
  | 'unknown-group'
  | 'unknown-clip'
  | 'invalid-arguments'
  | 'cancelled'
  | 'stale-revision'

export class GameAssetAuthoringError extends Error {
  readonly code: GameAssetAuthoringErrorCode
  constructor(code: GameAssetAuthoringErrorCode, message: string) {
    super(message)
    this.name = 'GameAssetAuthoringError'
    this.code = code
  }
}

const PROFILE_ORDER: Record<GameAssetAuthoringProfile, number> = {
  legacy: 0,
  limited: 1,
  full: 2,
}

/**
 * Discover the authoring operations available for this document under a
 * caller profile. Pure and bounded: a fixed 12-row catalog whose
 * availability derives from committed state (shared rig, skins, clips,
 * parts) and the profile rank — 'legacy' (old host/generation) gets
 * discovery + clip sample only, 'limited' adds diagnostics/coverage but
 * no mutation planners, 'full' enables every operation the document
 * state supports. No filesystem destination exists anywhere in the rows.
 */
export function discoverGameAssetOperations(
  document: ProjectDocument,
  profile: GameAssetAuthoringProfile = 'full',
): GameAssetOperation[] {
  const rank = PROFILE_ORDER[profile]
  const hasRig = document.sharedRig !== undefined && document.sharedRig !== null
  const skinned = skinnedPartIds(document).length > 0
  const hasClips = document.clips.length > 0
  const hasParts = document.parts.length > 0
  const op = (
    id: GameAssetOperationId,
    via: GameAssetOperationSurface,
    minRank: number,
    supported: boolean,
    unsupportedReason: string,
  ): GameAssetOperation => {
    if (rank < minRank) {
      return {
        id, via, available: false,
        unavailableReason: profile === 'legacy'
          ? 'requires a host generation with the skin authoring surface; use the full/limited profile'
          : 'unavailable under the limited profile; mutations require the full profile',
      }
    }
    return supported
      ? { id, via, available: true, unavailableReason: null }
      : { id, via, available: false, unavailableReason: unsupportedReason }
  }
  return [
    op('rig-create', 'edit-batch:capture-shared-rig', 2, true, ''),
    op('rig-adopt', 'edit-batch:bind-skin', 2, hasRig, 'document declares no shared rig; capture or create one first'),
    op('scoped-weights', 'edit-batch:set-skin-weights', 2, hasRig, 'document declares no shared rig; capture or create one first'),
    op('envelope-bind', 'edit-batch:set-skin-weights', 2, hasRig && skinned, 'no skinned part to author envelope weights on; bind a part first'),
    op('chain-bind', 'edit-batch:bind-procedural-chain', 2, hasRig, 'document declares no shared rig; capture or create one first'),
    op('weight-transfer', 'edit-batch:transfer-weights', 2, skinned, 'no skinned part to transfer weights from; bind a part first'),
    op('rigid-swap', 'edit-batch:replace-component', 2, hasParts, 'document has no parts to replace'),
    op('weighted-swap', 'edit-batch:exchange-weighted-module', 2, skinned, 'no weighted module source is bound; bind a part first'),
    op('module-exchange', 'edit-batch:exchange-weighted-module', 2, hasParts, 'document has no parts to extract as modules'),
    op('clip-sample', 'inspection:skin-authoring', 0, hasClips, 'document has no clips to sample'),
    op('coverage', 'inspection:motion-analysis', 1, hasClips, 'document has no clips to review'),
    op('delivery-check', 'inspection:asset-check', 1, hasParts, 'document has no parts to check'),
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

export interface SummarizeSkinAuthoringOptions {
  partId?: string
  groupId?: string
  includeDescendants?: boolean
  clipId?: string
  frame?: number
  profile?: GameAssetAuthoringProfile
  /** Pinned revision the caller planned against; mismatch rejects stale. */
  expectedRevision?: number
  cursor?: { revision: number; offset: number }
  signal?: AbortSignal
  /** False once the caller's generation moved on (stale rejection). */
  isCurrent?: () => boolean
}

/**
 * Paged per-part skin summaries in document order plus the operation
 * catalog. Cancellation is cooperative: an aborted signal (or a moved
 * generation) rejects before any row is produced, and again between
 * the catalog and the page. Rows carry counts/joint names only.
 */
export function summarizeSkinAuthoring(
  document: ProjectDocument,
  revision: number,
  options: SummarizeSkinAuthoringOptions = {},
): SkinAuthoringSummary {
  const fail = (code: GameAssetAuthoringErrorCode, message: string): never => {
    throw new GameAssetAuthoringError(code, message)
  }
  const checkLive = (): void => {
    if (options.signal?.aborted) fail('cancelled', 'skin authoring summary cancelled')
    if (options.isCurrent !== undefined && !options.isCurrent()) {
      fail('stale-revision', 'skin authoring summary is stale (generation moved on)')
    }
  }
  checkLive()
  if (options.expectedRevision !== undefined && options.expectedRevision !== revision) {
    fail('stale-revision', `stale revision: expected ${options.expectedRevision}, current ${revision}`)
  }
  if (options.cursor !== undefined && options.cursor.revision !== revision) {
    fail('stale-revision', 'inspection cursor belongs to another revision')
  }
  if (options.partId !== undefined && options.groupId !== undefined) {
    fail('invalid-arguments', 'partId and groupId are mutually exclusive')
  }

  let scopedIds: string[]
  if (options.partId !== undefined) {
    if (!document.parts.some((p) => p.id === options.partId)) {
      fail('unknown-part', `unknown part "${options.partId}"`)
    }
    scopedIds = [options.partId]
  } else if (options.groupId !== undefined) {
    if (!document.groups.some((g) => g.id === options.groupId)) {
      fail('unknown-group', `unknown group "${options.groupId}"`)
    }
    const groupId = options.groupId
    const descendants = options.includeDescendants === true
      ? new Set(descendantPartIds(document, groupId))
      : null
    scopedIds = document.parts
      .filter((p) => p.parentGroupId === groupId || descendants?.has(p.id) === true)
      .map((p) => p.id)
  } else {
    scopedIds = document.parts.map((p) => p.id)
  }

  const issueByPart = new Map<string, Array<{ code: string; message: string }>>()
  for (const issue of validatePartSkinRecords(document)) {
    // ValidationIssue paths are `skins[<recordIndex>]...`; the record at
    // that index owns the diagnostic. The part-id fallback covers paths
    // outside the skins array.
    const recordIndex = /^skins\[(\d+)\]/.exec(issue.path)?.[1]
    const partId = recordIndex !== undefined
      ? document.skins?.[Number(recordIndex)]?.partId
      : /part "([^"]+)"/.exec(issue.message)?.[1]
    const owner = partId !== undefined && scopedIds.includes(partId) ? partId : undefined
    if (owner !== undefined) {
      const list = issueByPart.get(owner) ?? []
      if (list.length < GAME_ASSET_AUTHORING_MAX_DIAGNOSTICS_PER_PART) {
        list.push({ code: 'skin-validation', message: issue.message })
      }
      issueByPart.set(owner, list)
    }
  }
  const recipePartIds = new Set(
    (document.recipes ?? []).flatMap((r) => ('partId' in r ? [r.partId] : [])),
  )
  const sharedFamily = skinFamilyRefForRig(document.sharedRig)

  checkLive()
  const offset = options.cursor?.offset ?? 0
  if (options.cursor !== undefined && offset >= scopedIds.length && scopedIds.length > 0) {
    fail('invalid-arguments', 'cursor offset is outside the current result set')
  }
  const pageIds = scopedIds.slice(offset, offset + GAME_ASSET_AUTHORING_MAX_PAGE_ROWS)
  const partById = new Map(document.parts.map((p) => [p.id, p]))
  const items: SkinAuthoringPartSummary[] = pageIds.map((partId) => {
    const part = partById.get(partId)!
    const record = skinRecordFor(document, partId)
    const joints = record === undefined
      ? []
      : [...new Set(record.rows.flatMap((r) => r.influences.map((i) => i.joint)))].sort()
    return {
      partId,
      skinned: record !== undefined,
      family: record === undefined
        ? null
        : {
            namespace: record.family.namespace,
            profile: record.family.profile,
            revision: record.family.revision,
          },
      rowCount: record?.rows.length ?? 0,
      joints,
      vertexCount: part.mesh.vertices.length,
      faceCount: part.mesh.faces.length,
      procedural: recipePartIds.has(partId),
      diagnostics: issueByPart.get(partId) ?? [],
    }
  })
  const nextOffset = offset + pageIds.length

  let clipSample: SkinAuthoringClipSample | null = null
  if (options.clipId !== undefined) {
    const clip = document.clips.find((c) => c.id === options.clipId)
    if (clip === undefined) fail('unknown-clip', `unknown clip "${options.clipId}"`)
    if (options.frame !== undefined
      && (!Number.isSafeInteger(options.frame) || options.frame < 0 || options.frame > clip!.endFrame)) {
      fail('invalid-arguments', `frame must be within clip "${options.clipId}" (0..${clip!.endFrame})`)
    }
    const nodeIds = clip!.tracks.map((t) => t.nodeId)
    clipSample = {
      clipId: clip!.id,
      frame: options.frame ?? null,
      endFrame: clip!.endFrame,
      trackCount: clip!.tracks.length,
      keyCount: clip!.tracks.reduce((sum, t) => sum + t.keys.length, 0),
      nodeIds: nodeIds.slice(0, GAME_ASSET_AUTHORING_MAX_PAGE_ROWS),
      truncated: nodeIds.length > GAME_ASSET_AUTHORING_MAX_PAGE_ROWS,
    }
  }

  checkLive()
  return {
    profile: options.profile ?? 'full',
    totals: {
      partCount: document.parts.length,
      skinnedPartCount: skinnedPartIds(document).length,
      hasSharedRig: sharedFamily !== null,
      clipCount: document.clips.length,
    },
    operations: discoverGameAssetOperations(document, options.profile ?? 'full'),
    items,
    clipSample,
    nextCursor: nextOffset < scopedIds.length ? { revision, offset: nextOffset } : null,
  }
}
