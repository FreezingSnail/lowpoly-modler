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
  type SharedRigClipEligibility,
} from '../export/sharedRigExport'
import { assetProfileOf, type AssetCheckResult } from '../scripting/assetCheck'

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
  return {
    clipRows,
    eligibleClipIds: clipRows
      .filter((row) => row.eligible)
      .map((row) => row.clipId),
    rigProblems: glbRigProblemMessages(document, diagnostics),
    rigDiagnostics: diagnostics,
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
): ExportProjectGlbOptions {
  if (mode !== 'animation-library') {
    return { mode }
  }
  const selected = new Set(selectedClipIds)
  return {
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

/** One concise report line per check, for the export dialog. */
export function summarizeAssetCheck(result: AssetCheckResult): string[] {
  return result.checks.map(
    (check) =>
      `${check.id} ${check.status.toUpperCase()} — ${check.message}` +
      (check.nodeIds.length > 0 ? ` [${check.nodeIds.join(', ')}]` : ''),
  )
}
