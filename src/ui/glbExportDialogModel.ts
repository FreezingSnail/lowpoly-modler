/**
 * Pure planning for the editor GLB export dialog.
 *
 * The dialog freezes one committed document snapshot and asks this module
 * which export shape is offered, which clips may enter an animation library
 * and why the others may not, and whether the frozen rig still promises the
 * stable paths exports rely on. Eligibility itself comes from the shared
 * exporter helpers in `export/sharedRigExport.ts` (also used by MCP), so the
 * picker never re-derives a rule the exporter would decide differently; this
 * module only formats those decisions for display and tracks the user's
 * library selection. No exporter, browser, or Tauri API runs here.
 */

import type { ProjectDocument } from '../editor/document'
import {
  evaluateSharedRigCompatibility,
  validateSharedRigDefinition,
  type SharedRigDiagnostic,
} from '../editor/sharedRig'
import {
  evaluateSharedRigClipEligibilities,
  type ExportProjectGlbOptions,
  type GlbExportMode,
  type GlbExportProfile,
  type SharedRigClipEligibility,
} from '../export/sharedRigExport'
import { isSkeletalSharedRig } from '../editor/sharedRig'
import {
  SKELETAL_LIBRARY_GATE,
  skeletalExportProfileInfo,
} from '../editor/skeletalRig'
import { assetProfileOf, type AssetCheckResult } from '../scripting/assetCheck'
import {
  planGameDeliveryCheck,
  summarizeGameDelivery,
  type GameDeliveryCheckResult,
  type GameDeliveryIssue,
  type GameDeliveryLimits,
} from '../scripting/gameDeliveryCheck'

/** One radio choice in the export dialog, in display order. */
export interface GlbExportChoice {
  mode: GlbExportMode
  label: string
  description: string
}

/** The three editor export actions, bundled first. */
export const GLB_EXPORT_CHOICES: readonly GlbExportChoice[] = [
  {
    mode: 'model-with-animations',
    label: 'Model + Animations',
    description:
      'The rest model with every nonempty clip. This is the existing bundled export.',
  },
  {
    mode: 'model-only',
    label: 'Model Only',
    description:
      'The rest model with no clips. Load its animation from an animation library instead.',
  },
  {
    mode: 'animation-library',
    label: 'Animation Library',
    description:
      'Only the shared rig pivots and the selected clips — no meshes, materials, or textures.',
  },
]

/** The pre-dialog behavior: a plain Export GLB click exported the bundle. */
export const DEFAULT_GLB_EXPORT_MODE: GlbExportMode =
  'model-with-animations'

/** One clip row in the library picker, with its ineligibility reason. */
export interface GlbExportClipRow {
  clipId: string
  clipName: string
  /** Runtime name the exporter assigns; `null` for empty clips. */
  runtimeName: string | null
  eligible: boolean
  /** Human-readable reason the clip cannot enter a library, when ineligible. */
  reason: string | null
}

/** Everything the frozen snapshot already decides before the user chooses. */
export interface GlbExportPlan {
  /** Clip rows in document order. */
  clipRows: GlbExportClipRow[]
  /** Ids of clips eligible for an animation library, in document order. */
  eligibleClipIds: string[]
  /**
   * Why the declared Shared Rig currently blocks every export that promises
   * its stable layout (structural problems plus live-hierarchy drift
   * diagnostics), naming the affected control and what changed. Empty when
   * there is no rig or the rig still matches the live hierarchy.
   */
  rigProblems: string[]
  /** Structured rig diagnostics behind {@link GlbExportPlan.rigProblems}. */
  rigDiagnostics: readonly SharedRigDiagnostic[]
  /** R6 game-delivery check (legacy profile) for the default asset root. */
  delivery: GameDeliveryCheckResult
  /**
   * Serializer profile for this document: `skeletal` for a skin-v1 rig
   * (bundled/model-only tested in S5; mesh-free skin-declared library
   * gated on the verified Godot importer profile in S6), else `rigid`.
   */
  profile: GlbExportProfile
  /** Honest library-gate note for skeletal documents; null for rigid. */
  libraryGateNote: string | null
}

export type { GameDeliveryCheckResult, GameDeliveryIssue, GameDeliveryLimits }

/**
 * Parse the dialog's raw limit strings. Invalid numerics are reported in
 * `invalidFields` and omitted from `limits` — never silently treated as
 * unlimited by the dialog; the planner independently re-validates.
 */
export function parseGlbDeliveryLimits(raw: {
  maxSpan?: string
  maxMeshes?: string
  maxSurfaces?: string
  maxTriangles?: string
  maxMaterials?: string
  maxTextures?: string
}): { limits: GameDeliveryLimits; invalidFields: string[] } {
  const limits: GameDeliveryLimits = {}
  const invalidFields: string[] = []
  const span = (raw.maxSpan ?? '').trim()
  if (span !== '') {
    const v = Number(span)
    if (Number.isFinite(v) && v > 0) limits.maxSpanM = v
    else invalidFields.push('maxSpanM')
  }
  const count = (key: 'maxMeshes' | 'maxSurfaces' | 'maxTriangles' | 'maxMaterials' | 'maxTextures', value: string | undefined) => {
    const s = (value ?? '').trim()
    if (s === '') return
    const v = Number(s)
    if (Number.isSafeInteger(v) && v >= 0) limits[key] = v
    else invalidFields.push(key)
  }
  count('maxMeshes', raw.maxMeshes)
  count('maxSurfaces', raw.maxSurfaces)
  count('maxTriangles', raw.maxTriangles)
  count('maxMaterials', raw.maxMaterials)
  count('maxTextures', raw.maxTextures)
  return { limits, invalidFields }
}

/** R6 delivery check for the dialog: same planner the live API exposes. */
export function buildGlbDeliveryCheck(
  document: ProjectDocument,
  options: {
    rootGroupId?: string | null
    mode?: GlbExportMode
    limits?: GameDeliveryLimits
    rawLimits?: Parameters<typeof parseGlbDeliveryLimits>[0]
    checkedContextHash?: string
    profile?: 'legacy' | 'game'
    selectedClipIds?: readonly string[]
  } = {},
): GameDeliveryCheckResult {
  const roots = assetCheckRootOptions(document)
  const rootGroupId = options.rootGroupId ?? roots[0] ?? null
  const parsed = options.rawLimits ? parseGlbDeliveryLimits(options.rawLimits) : null
  // Only valid parsed values reach the planner; invalid raw fields are named
  // via invalidLimitFields so valid siblings (e.g. maxMeshes) are preserved
  // and the issue names the real offending input(s).
  const limits = parsed ? { ...options.limits, ...parsed.limits } : options.limits ?? {}
  return planGameDeliveryCheck({
    document,
    profile: options.profile ?? 'game',
    mode: options.mode ?? 'model-with-animations',
    rootGroupId,
    limits,
    invalidLimitFields: parsed?.invalidFields ?? [],
    checkedContextHash: options.checkedContextHash,
    selectedClipIds: options.selectedClipIds,
  })
}

/** Stable selection target for a finding: first node, else its clip, else root. */
export function gameDeliveryIssueTarget(issue: GameDeliveryIssue): string | null {
  return issue.nodeIds[0] ?? issue.clipId ?? issue.trackNodeId ?? null
}

/** One-line-per-finding summary for the dialog (non-pass checks + issues). */
export function summarizeGlbDelivery(result: GameDeliveryCheckResult): string[] {
  return summarizeGameDelivery(result)
}

function nodeDisplayName(document: ProjectDocument, nodeId: string): string {
  const node =
    document.groups.find((group) => group.id === nodeId) ??
    document.parts.find((part) => part.id === nodeId)
  return node === undefined ? nodeId : `"${node.name}" (${nodeId})`
}

/**
 * Format one clip's ineligibility for the picker, or `null` when the clip is
 * eligible. Messages name the blocking node, rig control, or missing rig so
 * the user knows which change made the clip unavailable.
 */
export function glbClipIneligibilityMessage(
  document: ProjectDocument,
  eligibility: SharedRigClipEligibility,
): string | null {
  if (eligibility.eligible) {
    return null
  }
  switch (eligibility.reason) {
    case 'empty-clip':
      return `Clip "${eligibility.clipName}" is empty — add a keyframe before including it in an animation library.`
    case 'shared-rig-required':
      return 'This project declares no Shared Rig — capture one from a pivot group before exporting an animation library.'
    case 'shared-rig-changed': {
      const diagnostics =
        evaluateSharedRigCompatibility(document)?.diagnostics ?? []
      const detail =
        diagnostics.length > 0
          ? diagnostics.map((diagnostic) => diagnostic.message).join('; ')
          : 'the stored declaration is structurally invalid'
      return `Shared rig changed (${detail}) — undo the change or capture a revised shared layout, then this clip can be exported again.`
    }
    case 'unregistered-target':
      return `Clip "${eligibility.clipName}" targets ${nodeDisplayName(document, eligibility.nodeId ?? '')}, which is not a registered shared rig control — only clips whose targets are all registered controls can enter an animation library.`
    default:
      return `Clip "${eligibility.clipName}" cannot be exported in an animation library.`
  }
}

/**
 * Collect every reason the frozen snapshot's Shared Rig blocks an export.
 * A structurally invalid declaration reports its validation issues; a stale
 * layout reports each compatibility diagnostic (missing control, changed
 * parent, changed rest field) by binding name.
 */
export function glbRigProblemMessages(
  document: ProjectDocument,
  diagnostics: readonly SharedRigDiagnostic[],
): string[] {
  if (document.sharedRig === undefined) {
    return []
  }
  const problems = validateSharedRigDefinition(document.sharedRig).map(
    (issue) => `Shared rig "${document.sharedRig!.exportNamespace}" is invalid: ${issue.path}: ${issue.message}`,
  )
  for (const diagnostic of diagnostics) {
    problems.push(
      `Shared rig "${document.sharedRig.exportNamespace}" no longer matches the live hierarchy: ${diagnostic.message}`,
    )
  }
  return problems
}

/** Build the picker plan for one committed document snapshot. */
export function buildGlbExportPlan(document: ProjectDocument): GlbExportPlan {
  const diagnostics =
    evaluateSharedRigCompatibility(document)?.diagnostics ?? []
  const clipRows = evaluateSharedRigClipEligibilities(document).map(
    (eligibility): GlbExportClipRow => ({
      clipId: eligibility.clipId,
      clipName: eligibility.clipName,
      runtimeName: eligibility.runtimeName,
      eligible: eligibility.eligible,
      reason: glbClipIneligibilityMessage(document, eligibility),
    }),
  )
  const profile: GlbExportProfile = isSkeletalSharedRig(document.sharedRig)
    ? 'skeletal'
    : 'rigid'
  return {
    clipRows,
    eligibleClipIds: clipRows
      .filter((row) => row.eligible)
      .map((row) => row.clipId),
    rigProblems: glbRigProblemMessages(document, diagnostics),
    rigDiagnostics: diagnostics,
    delivery: buildGlbDeliveryCheck(document, { profile: 'legacy' }),
    profile,
    libraryGateNote:
      profile === 'skeletal'
        ? skeletalExportProfileInfo(document.sharedRig).reason ??
          `Skeletal library: ${SKELETAL_LIBRARY_GATE}`
        : null,
  }
}

/** Initial library selection: every eligible clip, in document order. */
export function defaultGlbLibrarySelection(plan: GlbExportPlan): string[] {
  return [...plan.eligibleClipIds]
}

/** Toggle one clip in the library selection, preserving document order. */
export function toggleGlbLibraryClip(
  plan: GlbExportPlan,
  selectedClipIds: readonly string[],
  clipId: string,
): string[] {
  const selected = new Set(selectedClipIds)
  if (selected.has(clipId)) {
    selected.delete(clipId)
  } else {
    selected.add(clipId)
  }
  return plan.clipRows
    .map((row) => row.clipId)
    .filter((candidate) => selected.has(candidate))
}

/**
 * Whether the Export action may run for this choice. Every shape is blocked
 * while the declared rig is stale or invalid (the exporter would reject the
 * stable paths); a library additionally needs at least one selected clip
 * and every selected clip must be eligible, since a library never exports
 * half a clip.
 */
export function canExportGlb(
  plan: GlbExportPlan,
  mode: GlbExportMode,
  selectedClipIds: readonly string[],
): boolean {
  if (plan.rigProblems.length > 0) {
    return false
  }
  if (mode !== 'animation-library') {
    return true
  }
  if (selectedClipIds.length === 0) {
    return false
  }
  const eligible = new Set(plan.eligibleClipIds)
  return selectedClipIds.every((clipId) => eligible.has(clipId))
}

/**
 * Build the exporter options for the confirmed choice. Library selections
 * are emitted in document order (the exporter re-validates strictly either
 * way); the model shapes carry no clip list, matching the exporter contract.
 */
export function glbExportRequest(
  plan: GlbExportPlan,
  mode: GlbExportMode,
  selectedClipIds: readonly string[],
  profileOverride?: GlbExportProfile,
): ExportProjectGlbOptions {
  const profile = profileOverride ?? plan.profile
  const base: ExportProjectGlbOptions =
    profile === 'skeletal' ? { profile } : {}
  if (mode !== 'animation-library') {
    return { ...base, mode }
  }
  const selected = new Set(selectedClipIds)
  return {
    ...base,
    mode,
    clipIds: plan.clipRows
      .map((row) => row.clipId)
      .filter((clipId) => selected.has(clipId)),
  }
}

/**
 * Asset-check root options: top-level groups carrying a valid asset
 * profile, falling back to every top-level group when none is
 * profiled (checks needing the profile then report skipped).
 */
export function assetCheckRootOptions(document: ProjectDocument): string[] {
  const topLevel = document.groups.filter(
    (group) => group.parentGroupId === null,
  )
  const profiled = topLevel.filter(
    (group) => assetProfileOf(group) !== null,
  )
  return (profiled.length > 0 ? profiled : topLevel).map(
    (group) => group.id,
  )
}

/**
 * One coverage line for the export dialog, naming what the export-limits
 * measurement actually covered: the whole delivered document, or only
 * the selected root (with delivered counts and any partial rig cut).
 */
export function summarizeAssetCheckCoverage(result: AssetCheckResult): string {
  const { measurement } = result
  const counts =
    measurement.state === 'measured'
      ? `measured ${measurement.meshes} meshes, ${measurement.surfaces} surfaces`
      : `export geometry ${measurement.state}`
  if (result.coverage === 'full') {
    return `Coverage: full — ${counts} for the delivered document under root "${result.rootGroupId}".`
  }
  const delivered =
    measurement.deliveredMeshes !== null
      ? `; delivered document has ${measurement.deliveredMeshes} meshes, ${measurement.deliveredSurfaces} surfaces`
      : ''
  const rigCut = result.diagnostics.some(
    (diagnostic) => diagnostic.code === 'partial-shared-rig',
  )
    ? '; selected root cuts the Shared Rig — a static subgroup export of it is rejected'
    : ''
  return `Coverage: partial — ${counts} for selected root "${result.rootGroupId}" only${delivered}${rigCut}.`
}

/** One concise report line per check, for the export dialog. */
export function summarizeAssetCheck(result: AssetCheckResult): string[] {
  return result.checks.map(
    (check) =>
      `${check.id} ${check.status.toUpperCase()} — ${check.message}` +
      (check.nodeIds.length > 0 ? ` [${check.nodeIds.join(', ')}]` : ''),
  )
}
