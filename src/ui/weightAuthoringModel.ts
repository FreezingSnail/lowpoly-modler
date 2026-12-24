/**
 * W1 view model for {@link WeightAuthoringPanel} (pure; no React).
 *
 * App integration contract (later wiring, deliberately not done here):
 * mount `<WeightAuthoringPanel document revision partId selectedVertexIds
 * lockedVertexIds lockedChannels focusJoint segments mirrorPairs
 * mirrorBindingMap onApplyEdit onCancel />` beside the skin preview.
 * `onApplyEdit(edit, label)` must forward to `EditorSession.apply` so each
 * brush stroke / operation is exactly one undo step; `onCancel` clears the
 * host's transient preview state. The panel never mutates the document.
 */
import type { ProjectDocument } from '../editor/document'
import type { DocumentEdit as SessionEdit } from '../editor/session'
import { skinRecordFor } from '../editor/partSkin'
import { skinPaletteFor } from '../editor/skinDeformation'
import {
  jointSegmentsForPart,
  previewBrushStroke,
  previewEnvelope,
  previewMirrorWeights,
  previewNearestSegment,
  previewNormalize,
  previewNumericAssignment,
  previewRigidAssignment,
  previewSmooth,
  previewTwoJointBlend,
  rigSpaceVertexPositions,
  weightHeatmap,
  type JointSegment,
  type MirrorPair,
  type WeightAuthoringOptions,
  type WeightEditPreview,
  type WeightInfluence,
  type WeightLocks,
  type WeightVec3,
} from '../editor/weightAuthoring'

export type WeightActionKind =
  | 'rigid' | 'blend' | 'nearest' | 'envelope' | 'numeric' | 'brush' | 'normalize' | 'smooth' | 'mirror'

export interface WeightAuthoringViewModel {
  readonly partId: string
  readonly hasSkin: boolean
  readonly bindings: readonly string[]
  readonly focusJoint: string | null
  readonly heatmap: readonly { readonly vertexId: string; readonly value: number; readonly color: readonly [number, number, number]; readonly selected: boolean }[]
  readonly selectedRows: readonly { readonly vertexId: string; readonly influences: readonly WeightInfluence[] }[]
  readonly disabledReason: string | null
  readonly segments: readonly JointSegment[]
}

export interface WeightAuthoringInput {
  readonly document: ProjectDocument
  readonly partId: string | null
  readonly selectedVertexIds?: readonly string[]
  readonly lockedVertexIds?: readonly string[]
  readonly lockedChannels?: WeightLocks['lockedChannels']
  readonly focusJoint?: string
  readonly segments?: readonly JointSegment[]
  /** Host disabled reason (no part, locked role, …); wins over local reasons. */
  readonly disabledReason?: string | null
}

export function buildWeightAuthoringViewModel(input: WeightAuthoringInput): WeightAuthoringViewModel {
  const { document, partId } = input
  const record = partId ? skinRecordFor(document, partId) : undefined
  const palette = skinPaletteFor(document)
  const bindings = (palette ?? []).map((j) => j.bindingName)
  const focusJoint = input.focusJoint && bindings.includes(input.focusJoint) ? input.focusJoint : (bindings[0] ?? null)
  const selected = new Set(input.selectedVertexIds ?? [])
  const heatmap = partId && record
    ? weightHeatmap(document, partId, focusJoint ?? '').map((h) => ({ ...h, selected: selected.has(h.vertexId) }))
    : []
  const selectedRows = (input.selectedVertexIds ?? []).flatMap((vertexId) => {
    const row = record?.rows.find((r) => r.vertexId === vertexId)
    return row ? [{ vertexId, influences: row.influences }] : []
  })
  let disabledReason: string | null = input.disabledReason ?? null
  if (disabledReason === null && !partId) disabledReason = 'Weight authoring unavailable: select a skinned part.'
  else if (disabledReason === null && record === undefined) disabledReason = `Weight authoring unavailable: part "${partId}" has no skin record; bind it first.`
  else if (disabledReason === null && palette === null) disabledReason = 'Weight authoring unavailable: no live rig palette.'
  else if (disabledReason === null && selected.size === 0) disabledReason = 'Weight authoring unavailable: select at least one vertex.'
  return {
    partId: partId ?? '', hasSkin: record !== undefined, bindings, focusJoint, heatmap, selectedRows,
    disabledReason,
    segments: input.segments ?? (partId ? jointSegmentsForPart(document, partId) : []),
  }
}

/** Parse "shoulder:0.5, elbow:5" (unnormalized allowed) → influences, or error text. */
export function parseNumericAssignment(text: string): { influences: WeightInfluence[] } | { error: string } {
  const influences: WeightInfluence[] = []
  for (const part of text.split(',')) {
    const trimmed = part.trim()
    if (trimmed === '') continue
    const m = /^([A-Za-z0-9._-]+)\s*:\s*(.+)$/.exec(trimmed)
    if (!m) return { error: `Cannot parse "${trimmed}"; use binding:weight pairs.` }
    const weight = Number(m[2])
    if (!Number.isFinite(weight) || weight < 0) return { error: `Weight for "${m[1]}" must be a finite number >= 0.` }
    influences.push({ joint: m[1]!, weight })
  }
  if (influences.length === 0) return { error: 'Enter at least one binding:weight pair.' }
  return { influences }
}

export function formatNumericAssignment(influences: readonly WeightInfluence[]): string {
  return influences.map((i) => `${i.joint}:${Number(i.weight.toFixed(4))}`).join(', ')
}

export interface WeightActionSpec {
  readonly kind: WeightActionKind
  readonly binding?: string
  readonly bindingB?: string
  readonly weightA?: number
  readonly radius?: number
  readonly strength?: number
  readonly factor?: number
  readonly numericText?: string
  readonly brushCenter?: WeightVec3
  readonly mirrorPairs?: readonly MirrorPair[]
  readonly mirrorBindingMap?: Readonly<Record<string, string>>
}

export function weightActionDisabledReason(
  vm: WeightAuthoringViewModel,
  spec: WeightActionSpec,
): string | null {
  if (vm.disabledReason !== null) return vm.disabledReason
  if ((spec.kind === 'rigid' || spec.kind === 'blend') && (!spec.binding || !vm.bindings.includes(spec.binding))) {
    return `Choose a registered binding for ${spec.kind === 'rigid' ? 'rigid assignment' : 'two-joint blend'}.`
  }
  if (spec.kind === 'blend' && (!spec.bindingB || !vm.bindings.includes(spec.bindingB))) return 'Choose a second registered binding for the blend.'
  if ((spec.kind === 'nearest' || spec.kind === 'envelope') && vm.segments.length === 0) return 'No joint segments available for this part.'
  if (spec.kind === 'envelope' && (!(spec.radius !== undefined) || !(spec.radius > 0))) return 'Envelope needs an explicit radius > 0.'
  if (spec.kind === 'brush' && !(spec.radius !== undefined && spec.radius > 0)) return 'Brush needs a radius > 0.'
  if (spec.kind === 'numeric') {
    const parsed = parseNumericAssignment(spec.numericText ?? '')
    if ('error' in parsed) return parsed.error
  }
  if (spec.kind === 'mirror') {
    if (!spec.mirrorPairs || spec.mirrorPairs.length === 0) return 'Mirror needs explicit counterpart pairs from the host; auto-mirror is refused.'
    if (!spec.mirrorBindingMap || Object.keys(spec.mirrorBindingMap).length === 0) return 'Mirror needs an explicit binding map.'
  }
  return null
}

/** Build (never apply) the preview for one stroke/operation. */
export function runWeightAction(
  document: ProjectDocument,
  partId: string,
  selectedVertexIds: readonly string[],
  spec: WeightActionSpec,
  extra: { readonly locks?: WeightLocks; readonly operationId?: string; readonly maxLossPerVertex?: number } = {},
): WeightEditPreview {
  const mirrorTargets = spec.kind === 'mirror'
    ? (spec.mirrorPairs ?? []).filter((p) => selectedVertexIds.includes(p.sourceVertexId)).map((p) => p.targetVertexId)
    : []
  const provenanceIds = [...new Set([...selectedVertexIds, ...mirrorTargets])]
  const opts: WeightAuthoringOptions = {
    provenance: { operationId: extra.operationId ?? `weight-${spec.kind}`, sourceVertexIds: provenanceIds },
    ...(extra.locks ? { locks: extra.locks } : {}),
    ...(extra.maxLossPerVertex !== undefined ? { maxLossPerVertex: extra.maxLossPerVertex } : {}),
  }
  switch (spec.kind) {
    case 'rigid':
      return previewRigidAssignment(document, partId, { bindingName: spec.binding ?? '', vertexIds: selectedVertexIds }, opts)
    case 'blend':
      return previewTwoJointBlend(document, partId, {
        bindingA: spec.binding ?? '', bindingB: spec.bindingB ?? '', weightA: spec.weightA ?? 0.5, vertexIds: selectedVertexIds,
      }, opts)
    case 'nearest':
      return previewNearestSegment(document, partId, { segments: jointSegmentsForPart(document, partId), vertexIds: selectedVertexIds }, opts)
    case 'envelope':
      return previewEnvelope(document, partId, {
        segments: jointSegmentsForPart(document, partId), radius: spec.radius ?? 0, vertexIds: selectedVertexIds,
      }, opts)
    case 'numeric': {
      const parsed = parseNumericAssignment(spec.numericText ?? '')
      if ('error' in parsed) {
        return previewNumericAssignment(document, partId, { assignments: [] }, {
          provenance: { operationId: 'weight-numeric', sourceVertexIds: [] },
        })
      }
      return previewNumericAssignment(document, partId, {
        assignments: selectedVertexIds.map((vertexId) => ({ vertexId, influences: parsed.influences })),
      }, opts)
    }
    case 'brush': {
      const positions = rigSpaceVertexPositions(document, partId)
      const stamps = spec.brushCenter ? [spec.brushCenter] : selectedVertexIds.flatMap((id) => {
        const p = positions.get(id); return p ? [p] : []
      })
      return previewBrushStroke(document, partId, {
        stamps, radius: spec.radius ?? 0, strength: spec.strength ?? 0.5,
        target: spec.binding ? [{ joint: spec.binding, weight: 1 }] : [],
        vertexIds: selectedVertexIds,
      }, opts)
    }
    case 'normalize':
      return previewNormalize(document, partId, { vertexIds: selectedVertexIds }, opts)
    case 'smooth':
      return previewSmooth(document, partId, { vertexIds: selectedVertexIds, factor: spec.factor ?? 0.5 }, opts)
    case 'mirror':
      return previewMirrorWeights(document, partId, {
        pairs: spec.mirrorPairs ?? [], bindingMap: spec.mirrorBindingMap ?? {}, sourceVertexIds: selectedVertexIds,
      }, opts)
  }
}

export type WeightAuthoringApply = (edit: SessionEdit, label: string) => void
export type WeightDocumentEdit = SessionEdit
