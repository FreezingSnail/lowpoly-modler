/**
 * Pure Shared Rig export planning: stable node names and paths, clip runtime
 * name allocation, and animation-library clip eligibility.
 *
 * This module owns no Three.js objects and runs no exporter. The scene
 * builders in `exportGlb.ts` consume these helpers so the model-with-clips,
 * model-only and animation-library GLBs all resolve control paths the same
 * way. Editor export pickers and MCP inspection/export layers reuse the same
 * eligibility and path helpers instead of re-deriving them.
 */

import type { AnimationClip } from '../editor/animationTypes'
import type { ProjectDocument } from '../editor/document'
import {
  evaluateSharedRigCompatibility,
  validateSharedRigDefinition,
  type SharedRigControl,
  type SharedRigDefinition,
  type SharedRigDiagnostic,
} from '../editor/sharedRig'
import { createRuntimeNameAllocator } from './runtimeNames'

/** The three GLB shapes a Shared Rig project can export. */
export type GlbExportMode =
  | 'model-with-animations'
  | 'model-only'
  | 'animation-library'

/**
 * GLB serializer profile. `'rigid'` (default) is the legacy carrier path —
 * byte-identical output, and it refuses documents carrying native skins.
 * `'skeletal'` selects the S5 bundled/model-only skinned path plus,
 * since S6, the mesh-free skin-declared `animation-library` path
 * (verified on Godot 4.7.2 `animation_library` importer, fps 120,
 * trimming off, optimizer off). It requires a `skin-v1` rig with
 * persisted skins. Mixing profiles (rigid library for a skeletal
 * document or skeletal library for a rigid one) is refused explicitly;
 * legacy rigid libraries remain available for rigid-v1 documents.
 */
export type GlbExportProfile = 'rigid' | 'skeletal'

/**
 * Structured form of the O1 consolidation opt-in (mirrors
 * `ConsolidateRigidGeometryOptions` in `rigidConsolidation.ts` without a
 * runtime dependency). `true` enables consolidation with default options;
 * the object form additionally threads caller protection through the
 * export path so protected/named nodes survive consolidation.
 */
export interface ConsolidateRigidGeometryExportOptions {
  /** Part ids the caller declares externally addressed; never merged. */
  protectedPartIds?: readonly string[]
  /** Group ids whose whole subtree is protected. */
  protectedGroupIds?: readonly string[]
  /** Minimum compatible siblings required to merge a group. Default 2. */
  minGroupSize?: number
}

/** Options for {@link exportProjectGlb} in `exportGlb.ts`. */
export interface ExportProjectGlbOptions {
  /** Defaults to `'model-with-animations'`, the pre-rig exporter behavior. */
  mode?: GlbExportMode
  /**
   * Serializer profile, default `'rigid'` (legacy bytes unchanged). Pass
   * `'skeletal'` for the bundled/model-only skinned export of a
   * `skin-v1` document with persisted skins, or (S6) its mesh-free
   * skin-declared `animation-library` export for sharing one clip file
   * across model variants.
   */
  profile?: GlbExportProfile
  /**
   * Stored clip ids to export. Only valid with
   * `mode: 'animation-library'`; the library rejects unknown, duplicate,
   * empty and ineligible selections instead of silently omitting clips.
   */
  clipIds?: readonly string[]
  /**
   * O1 (opt-in, default off): consolidate eligible rigid sibling geometry
   * via `consolidateRigidGeometry` on a projected copy before building the
   * scene. Off (the default) the output is byte-identical to the legacy
   * exporter. Ignored for `animation-library` (which carries no meshes).
   * Use `exportProjectGlbWithConsolidationReport` for the merge report
   * and decoded before/after counts. The object form threads
   * `protectedPartIds`/`protectedGroupIds`/`minGroupSize` through.
   */
  consolidateRigidGeometry?: boolean | ConsolidateRigidGeometryExportOptions
}

export type SharedRigExportErrorCode =
  | 'shared-rig-required'
  | 'shared-rig-changed'
  | 'invalid-shared-rig'
  | 'unknown-clip'
  | 'incompatible-clip'
  | 'invalid-clip-selection'
  | 'invalid-export-mode'
  | 'skinned-export-unsupported'

/**
 * Structured export failure for Shared Rig requests. `code` mirrors the
 * transport-level codes the MCP layer reports (`shared-rig-required`,
 * `shared-rig-changed`, `unknown-clip`, `incompatible-clip`) so callers can
 * map failures without parsing messages. The message always names the
 * affected rig control, clip or target node.
 */
export class SharedRigExportError extends Error {
  readonly code: SharedRigExportErrorCode
  readonly clipId?: string
  readonly nodeId?: string
  readonly diagnostics?: readonly SharedRigDiagnostic[]

  constructor(
    code: SharedRigExportErrorCode,
    message: string,
    details: {
      clipId?: string
      nodeId?: string
      diagnostics?: readonly SharedRigDiagnostic[]
    } = {},
  ) {
    super(message)
    this.name = 'SharedRigExportError'
    this.code = code
    this.clipId = details.clipId
    this.nodeId = details.nodeId
    this.diagnostics = details.diagnostics
  }
}

/** Name of the identity container holding the registered control subtree. */
export function sharedRigContainerName(
  definition: Pick<SharedRigDefinition, 'exportNamespace'>,
): string {
  return `${definition.exportNamespace}_Rig`
}

/** Carrier (pivot) node name for one registered control. */
export function sharedRigPivotName(
  control: Pick<SharedRigControl, 'bindingName'>,
): string {
  return `${control.bindingName}_Pivot`
}

/** Fixed-offset contents node name for one registered control. */
export function sharedRigContentsName(
  control: Pick<SharedRigControl, 'bindingName'>,
): string {
  return `${control.bindingName}_Contents`
}

export interface SharedRigControlExportPath {
  /** Stored group id of the control in the editable hierarchy. */
  groupId: string
  bindingName: string
  parentGroupId: string | null
  containerName: string
  pivotName: string
  contentsName: string
  /**
   * Canonical resolved path of the pivot carrier, for example
   * `car_Rig/car_Pivot/car_Contents/front_left_wheel_Pivot`. This is the
   * root-relative path importers such as Godot resolve against the model.
   */
  path: string
  /** Recorded rest pose the exporter writes for this control. */
  rest: SharedRigControl['rest']
}

/**
 * Canonical carrier paths for every control in captured tree order. Paths
 * are derived only from the declaration, so copies of the same declaration
 * in different projects (different group ids, labels or attachments) yield
 * identical paths.
 */
export function sharedRigControlPaths(
  definition: SharedRigDefinition,
): SharedRigControlExportPath[] {
  const byGroupId = new Map(
    definition.controls.map((control) => [control.groupId, control] as const),
  )
  const containerName = sharedRigContainerName(definition)

  return definition.controls.map((control) => {
    const chain: SharedRigControl[] = []
    const seen = new Set<string>()
    let current: SharedRigControl | undefined = control
    while (current !== undefined) {
      if (seen.has(current.groupId)) {
        throw new Error(
          `Shared rig "${definition.exportNamespace}" control "${control.bindingName}" is part of a parent cycle`,
        )
      }
      seen.add(current.groupId)
      chain.unshift(current)
      current =
        current.parentGroupId === null
          ? undefined
          : byGroupId.get(current.parentGroupId)
    }

    const segments = [containerName]
    chain.forEach((ancestor, index) => {
      segments.push(sharedRigPivotName(ancestor))
      if (index < chain.length - 1) {
        segments.push(sharedRigContentsName(ancestor))
      }
    })

    return {
      groupId: control.groupId,
      bindingName: control.bindingName,
      parentGroupId: control.parentGroupId,
      containerName,
      pivotName: sharedRigPivotName(control),
      contentsName: sharedRigContentsName(control),
      path: segments.join('/'),
      rest: {
        position: { ...control.rest.position },
        rotation: { ...control.rest.rotation },
        scale: { ...control.rest.scale },
        pivot: { ...control.rest.pivot },
      },
    }
  })
}

/** Canonical carrier path for one control, addressed by stored group id. */
export function sharedRigControlPath(
  definition: SharedRigDefinition,
  groupId: string,
): string {
  const entry = sharedRigControlPaths(definition).find(
    (candidate) => candidate.groupId === groupId,
  )
  if (entry === undefined) {
    throw new Error(
      `Unknown shared rig control group "${groupId}" in rig "${definition.exportNamespace}"`,
    )
  }
  return entry.path
}

/** Group ids of every registered control in this project (empty if none). */
export function registeredControlGroupIds(
  document: ProjectDocument,
): ReadonlySet<string> {
  return new Set(
    (document.sharedRig?.controls ?? []).map((control) => control.groupId),
  )
}

/**
 * Return the declared Shared Rig, or throw a `shared-rig-required` error
 * naming the missing declaration.
 */
export function requireSharedRig(
  document: ProjectDocument,
): SharedRigDefinition {
  if (document.sharedRig === undefined) {
    throw new SharedRigExportError(
      'shared-rig-required',
      'This project declares no Shared Rig · capture one before exporting an animation library or shared model paths',
    )
  }
  return document.sharedRig
}

/**
 * Return the declaration only when it still matches the live hierarchy.
 * Structurally invalid declarations and stale layouts (missing, reparented
 * or moved controls) throw errors that name the affected control and what
 * changed, so exporters never promise stable paths they cannot keep.
 */
export function assertSharedRigCompatible(
  document: ProjectDocument,
): SharedRigDefinition {
  const definition = requireSharedRig(document)

  const issues = validateSharedRigDefinition(definition)
  if (issues.length > 0) {
    throw new SharedRigExportError(
      'invalid-shared-rig',
      `Shared rig "${definition.exportNamespace}" is structurally invalid: ${issues
        .map((issue) => `${issue.path}: ${issue.message}`)
        .join('; ')}`,
    )
  }

  const compatibility = evaluateSharedRigCompatibility(document)
  if (compatibility?.status === 'changed') {
    throw new SharedRigExportError(
      'shared-rig-changed',
      `Shared rig "${definition.exportNamespace}" no longer matches the live hierarchy: ${compatibility.diagnostics
        .map((diagnostic) => diagnostic.message)
        .join('; ')}`,
      { diagnostics: compatibility.diagnostics },
    )
  }

  return definition
}

/**
 * Allocate a runtime name for every nonempty clip in document order.
 *
 * Allocation always runs over the full document clip list, before any
 * library selection filtering, so a clip keeps the same runtime name in a
 * filtered animation library as in the bundled model export. Empty clips
 * consume no name, matching the bundled exporter.
 */
export function allocateDocumentClipRuntimeNames(
  document: ProjectDocument,
): ReadonlyMap<string, string> {
  const allocateName = createRuntimeNameAllocator('Clip')
  const names = new Map<string, string>()
  for (const clip of document.clips) {
    if (isEmptyClip(clip)) {
      continue
    }
    names.set(clip.id, allocateName(clip.name))
  }
  return names
}

/** Why a clip cannot travel in an animation library, in precedence order. */
export type SharedRigClipIneligibilityReason =
  | 'empty-clip'
  | 'shared-rig-required'
  | 'shared-rig-changed'
  | 'unregistered-target'

export interface SharedRigClipEligibility {
  clipId: string
  /** Authored display name from the project document. */
  clipName: string
  /**
   * Runtime name the bundled exporter would assign (`null` for empty
   * clips, which consume no name). Identical in library exports.
   */
  runtimeName: string | null
  eligible: boolean
  /** Present only when `eligible` is false. */
  reason?: SharedRigClipIneligibilityReason
  /**
   * First target node that is not a registered control. Present only for
   * `unregistered-target`; the node may be a part or an ordinary group.
   */
  nodeId?: string
}

function isEmptyClip(clip: AnimationClip): boolean {
  return (
    clip.tracks.length === 0 ||
    clip.tracks.some((track) => track.keys.length === 0)
  )
}

function evaluateClipEligibility(
  document: ProjectDocument,
  clip: AnimationClip,
  runtimeName: string | null,
): SharedRigClipEligibility {
  const base = {
    clipId: clip.id,
    clipName: clip.name,
    runtimeName,
  }

  if (isEmptyClip(clip)) {
    return { ...base, eligible: false, reason: 'empty-clip' }
  }

  const definition = document.sharedRig
  if (definition === undefined) {
    return { ...base, eligible: false, reason: 'shared-rig-required' }
  }

  const structurallyValid = validateSharedRigDefinition(definition).length === 0
  const compatibility = evaluateSharedRigCompatibility(document)
  if (!structurallyValid || compatibility?.status === 'changed') {
    return { ...base, eligible: false, reason: 'shared-rig-changed' }
  }

  const registered = registeredControlGroupIds(document)
  for (const track of clip.tracks) {
    if (!registered.has(track.nodeId)) {
      return {
        ...base,
        eligible: false,
        reason: 'unregistered-target',
        nodeId: track.nodeId,
      }
    }
  }

  return { ...base, eligible: true }
}

/**
 * Whether one clip may be exported in an animation library for this
 * document. Reasons are precedence-ordered `empty-clip`,
 * `shared-rig-required`, `shared-rig-changed`, then
 * `unregistered-target` (with the first offending node id).
 */
export function evaluateSharedRigClipEligibility(
  document: ProjectDocument,
  clip: AnimationClip,
): SharedRigClipEligibility {
  const runtimeName = isEmptyClip(clip)
    ? null
    : (allocateDocumentClipRuntimeNames(document).get(clip.id) ?? null)
  return evaluateClipEligibility(document, clip, runtimeName)
}

/** Eligibility for every committed clip, in document order. */
export function evaluateSharedRigClipEligibilities(
  document: ProjectDocument,
): SharedRigClipEligibility[] {
  const runtimeNames = allocateDocumentClipRuntimeNames(document)
  return document.clips.map((clip) =>
    evaluateClipEligibility(
      document,
      clip,
      isEmptyClip(clip) ? null : (runtimeNames.get(clip.id) ?? null),
    ),
  )
}

function nodeDisplayName(document: ProjectDocument, nodeId: string): string {
  const node =
    document.groups.find((group) => group.id === nodeId) ??
    document.parts.find((part) => part.id === nodeId)
  return node === undefined ? nodeId : `"${node.name}" (${nodeId})`
}

function eligibilityError(
  document: ProjectDocument,
  clip: AnimationClip,
  eligibility: SharedRigClipEligibility,
): SharedRigExportError {
  const label = `Clip "${clip.name}" ("${clip.id}")`
  switch (eligibility.reason) {
    case 'empty-clip':
      return new SharedRigExportError(
        'incompatible-clip',
        `${label} is empty and cannot be exported in an animation library`,
        { clipId: clip.id },
      )
    case 'shared-rig-required':
      return new SharedRigExportError(
        'shared-rig-required',
        `${label} cannot be exported in an animation library because this project declares no Shared Rig`,
        { clipId: clip.id },
      )
    case 'shared-rig-changed': {
      const diagnostics =
        evaluateSharedRigCompatibility(document)?.diagnostics ?? []
      const detail =
        diagnostics.length > 0
          ? diagnostics.map((diagnostic) => diagnostic.message).join('; ')
          : 'the stored declaration is structurally invalid'
      return new SharedRigExportError(
        'shared-rig-changed',
        `${label} cannot be exported until the shared rig matches the live hierarchy: ${detail}`,
        { clipId: clip.id, diagnostics },
      )
    }
    case 'unregistered-target':
      return new SharedRigExportError(
        'incompatible-clip',
        `${label} targets ${nodeDisplayName(document, eligibility.nodeId ?? '')}, which is not a registered shared rig control · only clips whose targets are all registered controls can enter an animation library`,
        { clipId: clip.id, nodeId: eligibility.nodeId },
      )
    default:
      return new SharedRigExportError(
        'incompatible-clip',
        `${label} cannot be exported in an animation library`,
        { clipId: clip.id },
      )
  }
}

/**
 * Validate an animation-library clip selection against a committed
 * document and return the selected clips in document order.
 *
 * The selection must be a nonempty list of distinct stored clip ids. Shape
 * problems (missing/empty/duplicate selections) throw
 * `invalid-clip-selection` first; remaining ids are then checked in request
 * order so the first unknown or ineligible clip is the one reported.
 * Nothing is silently omitted and a clip is never exported partially.
 */
export function validateAnimationLibraryClipSelection(
  document: ProjectDocument,
  clipIds: readonly string[] | undefined,
): AnimationClip[] {
  if (clipIds === undefined || clipIds.length === 0) {
    throw new SharedRigExportError(
      'invalid-clip-selection',
      'Animation library export requires at least one selected clip',
    )
  }

  const seen = new Set<string>()
  for (const clipId of clipIds) {
    if (seen.has(clipId)) {
      throw new SharedRigExportError(
        'invalid-clip-selection',
        `Animation library clip selection repeats clip "${clipId}"`,
        { clipId },
      )
    }
    seen.add(clipId)
  }

  const runtimeNames = allocateDocumentClipRuntimeNames(document)
  const selected = new Set<AnimationClip>()
  for (const clipId of clipIds) {
    const clip = document.clips.find((candidate) => candidate.id === clipId)
    if (clip === undefined) {
      throw new SharedRigExportError(
        'unknown-clip',
        `Unknown clip "${clipId}" in animation library selection`,
        { clipId },
      )
    }
    const eligibility = evaluateClipEligibility(
      document,
      clip,
      isEmptyClip(clip) ? null : (runtimeNames.get(clip.id) ?? null),
    )
    if (!eligibility.eligible) {
      throw eligibilityError(document, clip, eligibility)
    }
    selected.add(clip)
  }

  return document.clips.filter((clip) => selected.has(clip))
}
