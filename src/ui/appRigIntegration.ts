/**
 * App-side integration helpers for R5 (rigid component replacement) and
 * S1 (skeletal conversion). Pure + testable; App.tsx owns session/state.
 */
import type { ProjectDocument } from '../editor/document'
import {
  slotOccupancyOf,
  type ComponentReplacementLiveContext,
  type ComponentReplacementPlan,
} from '../editor/componentReplacement'
import {
  applySkeletalConversion,
  type SkeletalConversionPlan,
} from '../editor/skeletalRig'
import type { DocumentEdit } from '../editor/session'
import type { SharedRigSlot } from '../editor/sharedRig'
import type { RigComponentReplacementSource } from './RigComponentReplacementPanel'

/** Ancestor group ids of a node (self first), for group nodes. */
function groupAncestors(document: ProjectDocument, nodeId: string): string[] {
  const byId = new Map(document.groups.map((g) => [g.id, g]))
  const out: string[] = []
  const seen = new Set<string>()
  let current = byId.get(nodeId)?.parentGroupId ?? null
  if (byId.has(nodeId)) out.push(nodeId)
  while (current !== null && !seen.has(current)) {
    seen.add(current)
    out.push(current)
    current = byId.get(current)?.parentGroupId ?? null
  }
  return out
}

/**
 * Slot to prefill R5 from the current selection: the slot whose occupant
 * subtree contains the selection, else the slot anchored on the selected
 * (or ancestor) control group, else null.
 */
export function preferredRigSlotIdForSelection(
  document: ProjectDocument,
  selectedNodeId: string | null,
): string | null {
  if (selectedNodeId === null) return null
  const slots = document.sharedRig?.slots ?? []
  if (slots.length === 0) return null
  const slotIds = new Set(slots.map((s) => s.id))
  const startId =
    document.parts.find((p) => p.id === selectedNodeId)?.parentGroupId ??
    selectedNodeId
  const chain = groupAncestors(document, startId)
  if (chain.length === 0) return null
  const groupById = new Map(document.groups.map((g) => [g.id, g]))
  for (const id of chain) {
    const occ = slotOccupancyOf(groupById.get(id)!)
    if (occ !== null && slotIds.has(occ.slotId)) return occ.slotId
  }
  const anchorByGroup = new Map<string, string>()
  for (const slot of slots) {
    const control = document.sharedRig?.controls.find(
      (c) => c.bindingName === slot.anchorBinding,
    )
    if (control !== undefined) anchorByGroup.set(control.groupId, slot.id)
  }
  for (const id of chain) {
    const slotId = anchorByGroup.get(id)
    if (slotId !== undefined) return slotId
  }
  return null
}

/** Preferred slot first (panel initialises selection from slots[0]). */
export function orderSlotsForRigReplacement(
  slots: readonly SharedRigSlot[],
  preferredSlotId: string | null,
): SharedRigSlot[] {
  if (preferredSlotId === null) return [...slots]
  const preferred = slots.filter((s) => s.id === preferredSlotId)
  return [...preferred, ...slots.filter((s) => s.id !== preferredSlotId)]
}

export interface RigReplacementSourceInput {
  hostDocument: ProjectDocument
  propSources?: readonly RigComponentReplacementSource[]
  projectSource?: RigComponentReplacementSource | null
}

/**
 * Assemble R5 sources: explicit picked project first, then decoded
 * My Props documents. Deduped by source id; the host itself excluded.
 */
export function buildRigComponentReplacementSources(
  input: RigReplacementSourceInput,
): RigComponentReplacementSource[] {
  const out: RigComponentReplacementSource[] = []
  const seen = new Set<string>()
  const push = (source: RigComponentReplacementSource | null | undefined) => {
    if (source === null || source === undefined) return
    if (source.document === input.hostDocument) return
    if (source.document.id === input.hostDocument.id && source.id === input.hostDocument.id) return
    if (seen.has(source.id)) return
    seen.add(source.id)
    out.push(source)
  }
  push(input.projectSource)
  for (const source of input.propSources ?? []) push(source)
  return out
}

/**
 * Live apply context for an R5 plan, resolved from the CURRENT session
 * revision/generation and the live source descriptor matching the plan's
 * source identity. Returns null when the planned source is no longer
 * available (caller must refuse the apply). `expectedSourceRevision` is
 * always supplied from the plan pin when one exists, so a stale live source
 * revision rejects atomically in `componentReplacementEdit`/`apply`.
 */
export function rigComponentReplacementLiveContext(input: {
  plan: ComponentReplacementPlan
  revision: number
  generation: number
  sources: readonly RigComponentReplacementSource[]
}): ComponentReplacementLiveContext | null {
  const liveSource = input.sources.find(
    (s) => s.id === input.plan.sourceIdentity.sourceId || s.document.id === input.plan.sourceIdentity.sourceId,
  )
  if (liveSource === undefined) return null
  const expectedSourceRevision =
    input.plan.sourceIdentity.sourceRevision ?? input.plan.options.expectedSourceRevision
  return {
    revision: input.revision,
    generation: input.generation,
    sourceDocument: liveSource.document,
    ...(liveSource.revision !== undefined ? { sourceRevision: liveSource.revision } : {}),
    ...(expectedSourceRevision !== undefined ? { expectedSourceRevision } : {}),
  }
}

/**
 * S1 session edit for a dry-run plan: rechecks the plan against the live
 * document (root + mapped groups must still exist) inside the session
 * apply, then installs the planned definition as one undo step.
 */
export function skeletalPlanSessionEdit(plan: SkeletalConversionPlan): DocumentEdit {
  return (document) => {
    if (!plan.ok || plan.definition === null) {
      const first = plan.diagnostics.find((d) => d.severity === 'error')
      throw new Error(
        `Skeletal conversion is not applicable: ${first?.message ?? 'plan has blocking diagnostics'}`,
      )
    }
    const groupIds = new Set(document.groups.map((g) => g.id))
    const missing = [
      plan.rootGroupId,
      plan.definition.rootGroupId,
      ...plan.mapping.map((m) => m.groupId),
    ].filter((id): id is string => id !== null && !groupIds.has(id))
    if (missing.length > 0) {
      throw new Error(
        `Skeletal conversion preview is stale — group(s) ${missing.join(', ')} no longer exist; preview again`,
      )
    }
    return applySkeletalConversion(document, plan)
  }
}
